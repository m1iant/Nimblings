import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "@playwright/test";
import type { ViteDevServer } from "vite";
import { startNimblingsWorkspaceServer, type FlowRunPageDTO, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { CAPTAIN_GRAPH_CREATE_TOOL_ID } from "../../../../turnLoop";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { graphSourceArgs } from "../../../support/builders/graphSource";
import { testTime } from "../../../support/common/testTime";
import { test } from "../../../support/e2e/browserTest";
import { FakeProviderAdapter } from "../../../support/fakes/modelProviderFake";
import { questionnaireArgs } from "../../../support/fixtures/questionnaire.support";
import { closeAllConnections, startViteProxy } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

const prompt = "Build the branch failure review fixture.";
const graphName = "Handled branch review";
const failure = "Disk full on inventory branch B: " + "Unable to save the current inventory record. ".repeat(18);
const output = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? `artifacts/test-runs/questionnaire-inspector-${process.pid}`);
let workspace: string, host: StartedNimblingsWorkspaceServer | undefined, vite: ViteDevServer | undefined, baseUrl: string;

test.beforeEach(async ({ page }) => {
	workspace = await mkdtemp(join(tmpdir(), "nimblings-questionnaire-inspector-"));
	await mkdir(output, { recursive: true });
	// The existing parallel-branches fixture: a failed branch is consumed by
	// the join, then a Decision routes to a real AINode questionnaire.
	const graph = createGraphFixtureBuilder().start("start_1")
		.typeScriptNode("split_1", { code: 'return JSON.stringify({a: "go", b: "go"});' })
		.typeScriptNode("ok_1", { code: 'return "A ok";', label: "Available records" })
		.typeScriptNode("bad_1", { code: `throw new Error(${JSON.stringify(failure)});`, label: "Failed inventory branch" })
		.typeScriptNode("collect_1", { code: 'return JSON.stringify(Object.fromEntries(Object.entries(ctx.inputs).map(([name, input]) => [name, {status: input.status}])));', label: "Collect both branches" })
		.decisionNode("route_1", { code: 'return JSON.parse(ctx.handoffText ?? "{}").b.status === "failed" ? "review_1" : "done";', label: "Review handled failure" })
		.aiNode("review_1", { label: "Review inventory", context_mode: "fresh", initial_prompt: "Ask which inventory source should be used for the report." })
		.end("end_1")
		.edge("sf", "start_1", "split_1").edge("fa", "split_1", "ok_1").edge("fb", "split_1", "bad_1")
		.edge("ja", "ok_1", "collect_1", { input_name: "a" }).edge("jb", "bad_1", "collect_1", { input_name: "b" })
		.edge("jd", "collect_1", "route_1").edge("dq", "route_1", "review_1", { condition: { kind: "decision_case", value: "review_1" } })
		.edge("de", "route_1", "end_1", { condition: { kind: "decision_case", value: "done" } }).edge("qe", "review_1", "end_1").build();
	const adapter = new FakeProviderAdapter({ id: "fake-questionnaire-inspector", scripts: [
		{ script_id: "question", match: { provenance: { graph_node_id: "review_1" } }, events: [{ kind: "tool_call_completed", tool_call: {
			tool_call_id: "inventory_question", tool_id: "tool:user.input_request",
			arguments_json: questionnaireArgs("Use the surviving inventory data, or wait for the failed source to be repaired?", "Data source"),
		} }] },
		{ script_id: "ready", match: { contains_text: graphName }, events: [{ kind: "text_delta", text: "The review workflow is ready." }] },
		{ script_id: "build", match: { contains_text: prompt }, events: [{ kind: "tool_call_completed", tool_call: {
			tool_call_id: "build_review", tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID,
			arguments_json: graphSourceArgs({ name: graphName, execution_profile: { rerun: "safe", recovery: "resume", reason: "Isolated UI regression fixture." }, draft_graph: graph }),
		} }] },
	] });
	const stream = adapter.stream.bind(adapter);
	adapter.stream = async function* (input) {
		const errors = input.request.input.flatMap(item => item.tool_result?.ok === false ? [item.tool_result] : []);
		if (errors.length) await writeFile(join(output, `fixture-errors-${test.info().testId}.json`), JSON.stringify(errors, null, 2));
		yield* stream(input);
	};
	host = await startNimblingsWorkspaceServer({ workspaceRoot: workspace, globalConfigPath: join(workspace, "global.json"), skillUserHome: join(workspace, "home"),
		host: "127.0.0.1", port: 0, liveProviderCalls: false, modelAdapters: [adapter],
		model: { provider_id: adapter.id, model_id: "deterministic" }, graphGeneratorModel: { provider_id: adapter.id, model_id: "deterministic" },
	});
	const proxy = await startViteProxy(host.url, "workspace"); vite = proxy.server; baseUrl = proxy.baseUrl;
	await page.addInitScript(() => window.addEventListener("error", event => {
		if (event.message.startsWith("ResizeObserver loop")) { event.preventDefault(); event.stopImmediatePropagation(); }
	}, true));
	await writeFile(join(output, `owned-${test.info().testId}.json`), JSON.stringify({ workspace, product_url: host.url, web_url: baseUrl, pid: process.pid, live_provider_calls: false }));
});

test.afterEach(async () => {
	closeAllConnections(host?.listener.server); closeAllConnections(vite?.httpServer);
	try {
		const closed = await Promise.allSettled([host?.close(), vite?.close()]);
		for (const result of closed) if (result.status === "rejected") throw result.reason;
	} finally {
		await rm(workspace, { recursive: true, force: true });
		await writeFile(join(output, `closed-${test.info().testId}.json`), JSON.stringify({ workspace_removed: !existsSync(workspace), product_closed: !host?.listener.server.listening, web_closed: !vite?.httpServer?.listening }));
		host = undefined; vite = undefined;
	}
});

for (const theme of ["classic", "notebook"] as const) for (const width of [1200, 1440]) {
	test(`questionnaire layout and handled failure Inspector (${theme}, ${width})`, async ({ page }) => {
		test.setTimeout(testTime(90_000));
		await page.setViewportSize({ width, height: width === 1200 ? 800 : 900 });
		await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
		await page.goto(`${baseUrl}/ui`);
		await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill(prompt);
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect(page.getByText("The review workflow is ready.", { exact: true })).toBeVisible();
		const graph = page.locator('.tree-title[data-tree-kind="graph"]', { hasText: graphName });
		await graph.click();
		await page.getByRole("button", { name: "Run", exact: true }).click();
		const flowRow = page.locator('.tree-title[data-tree-kind="flow"]').first();
		await expect(flowRow).toBeVisible();
		const sessionId = new URL(page.url()).searchParams.get("session")!;
		const flowRunId = (await flowRow.getAttribute("data-tree-item-id"))!.slice("flow-run:".length);
		let flowRun: FlowRunPageDTO;
		await expect.poll(async () => {
			flowRun = await (await page.request.get(`${host!.url}/sessions/${sessionId}/flow-runs/${flowRunId}`)).json();
			const attempts = flowRun.presentation?.visits.flatMap(visit => visit.attempts) ?? [];
			return { flow: flowRun.flow_status, failed: attempts.find(attempt => attempt.graph_node_id === "bad_1")?.status,
				join: attempts.find(attempt => attempt.graph_node_id === "collect_1")?.status,
				route: attempts.find(attempt => attempt.graph_node_id === "route_1")?.status };
		}, { timeout: testTime(20_000) }).toEqual({ flow: "waiting_input", failed: "failed", join: "succeeded", route: "succeeded" });
		const attempts = flowRun!.presentation!.visits.flatMap(visit => visit.attempts);
		const failed = attempts.find(attempt => attempt.graph_node_id === "bad_1")!;
		expect(failed.status).toBe("failed");
		expect(failed.error?.message).toContain("Disk full on inventory branch B");
		for (const id of ["collect_1", "route_1"]) expect(attempts.find(attempt => attempt.graph_node_id === id)?.status).toBe("succeeded");
		expect(flowRun!.recovery?.needed).not.toBe(true);
		await flowRow.click();
		await page.getByRole("region", { name: "AINodes needing attention" }).getByRole("button", { name: "Open conversation", exact: true }).click();
		const card = page.locator(".questionnaire-form");
		await expect(card).toBeVisible();
		await page.evaluate(() => document.fonts.ready);
		const layout = await card.evaluate(form => {
			const box = (selector: string) => form.querySelector(selector)!.getBoundingClientRect().toJSON();
			return { columns: getComputedStyle(form).gridTemplateColumns, legend: box("legend"), option: box(".questionnaire-option"), radio: box('input[type="radio"]'), fieldset: box("fieldset"), answer: box('button[type="submit"]'), width: innerWidth, documentWidth: document.documentElement.scrollWidth };
		});
		await page.screenshot({ path: join(output, `questionnaire-${theme}-${width}.png`) });
		expect.soft(layout.columns.trim().split(/\s+/)).toHaveLength(1);
		expect.soft(layout.legend.bottom).toBeLessThanOrEqual(layout.option.top);
		expect.soft(layout.radio.width).toBeGreaterThanOrEqual(14);
		expect.soft(layout.radio.height).toBeGreaterThanOrEqual(14);
		expect.soft(layout.radio.height).toBeLessThanOrEqual(24);
		expect.soft(layout.answer.top).toBeGreaterThanOrEqual(layout.fieldset.bottom - 1);
		expect.soft(layout.answer.top - layout.fieldset.bottom).toBeLessThanOrEqual(20);
		expect.soft(layout.documentWidth).toBeLessThanOrEqual(layout.width + 1);
		await graph.click();
		await page.locator('.react-flow__node[data-id="bad_1"]').click();
		const inspector = page.locator(".graph-node-inspector");
		await expect(inspector).toContainText("Failed inventory branch");
		expect.soft(await inspector.innerText()).not.toContain("No result yet.");
		await page.getByRole("button", { name: "Fit all", exact: true }).click();
		await page.screenshot({ path: join(output, `inspector-result-${theme}-${width}.png`) });
		await inspector.getByRole("tab", { name: /^Attempts/ }).click();
		const error = inspector.locator(".inspector-attempt-error");
		expect.soft(await error.count()).toBe(1);
		let errorLayout;
		if (await error.count()) {
			await expect(error).toHaveText(failed.error!.message);
			await error.hover();
			await expect(error).toHaveAttribute("title", failed.error!.message);
			errorLayout = await error.evaluate(element => ({ width: element.clientWidth, contentWidth: element.scrollWidth, overflow: getComputedStyle(element).overflow, ellipsis: getComputedStyle(element).textOverflow }));
			expect(errorLayout.contentWidth).toBeGreaterThan(errorLayout.width);
			expect(errorLayout.overflow).toBe("hidden");
			expect(errorLayout.ellipsis).toBe("ellipsis");
		}
		await page.screenshot({ path: join(output, `inspector-${theme}-${width}.png`) });
		await writeFile(join(output, `facts-${theme}-${width}.json`), JSON.stringify({ layout, errorLayout, failed_attempt: failed, flow_status: flowRun!.flow_status, recovery: flowRun!.recovery }, null, 2));
	});
}
