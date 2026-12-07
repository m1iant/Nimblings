import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { ViteDevServer } from "vite";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { CAPTAIN_GRAPH_CREATE_TOOL_ID } from "../../../../turnLoop";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { graphSourceArgs } from "../../../support/builders/graphSource";
import { testTime } from "../../../support/common/testTime";
import { FakeProviderAdapter, type FakeProviderScript } from "../../../support/fakes/modelProviderFake";
import { closeAllConnections, startViteProxy } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

const prompt = "Create a workflow for the pause button acceptance check.";
const graphName = "Pause acceptance workflow";
const output = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? `artifacts/test-runs/flow-pause-${process.pid}`);
const screenshotRoot = resolve(".tmp/wp16");
let workspace: string, host: StartedNimblingsWorkspaceServer | undefined, vite: ViteDevServer | undefined, baseUrl: string;
let questionRequests = 0;

async function captureGraphLayout(page: Page, theme: string, state: "running" | "done") {
	const graph = page.locator(".graph-page");
	const canvas = graph.getByTestId("graph-canvas");
	await expect(canvas).toBeVisible();
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	const top = await canvas.evaluate(element => new Promise<number>(resolve => {
		let previous = element.getBoundingClientRect().top, stable = 0;
		const measure = () => {
			const current = element.getBoundingClientRect().top;
			stable = Math.abs(current - previous) < 0.1 ? stable + 1 : 0;
			previous = current;
			if (stable >= 4) resolve(current);
			else requestAnimationFrame(measure);
		};
		requestAnimationFrame(measure);
	}));
	const strip = graph.locator(".graph-runtime-strip");
	const header = await strip.boundingBox();
	const run = await strip.getByRole("button", { name: "Run", exact: true }).boundingBox();
	const details = await strip.getByRole("button", { name: "Graph details", exact: true }).boundingBox();
	await mkdir(screenshotRoot, { recursive: true });
	await page.screenshot({ path: join(screenshotRoot, `graph-jump-${theme}-${state}.png`) });
	return { canvas_top: top, header_height: header!.height, run_x: run!.x, details_x: details!.x };
}

test.beforeEach(async ({ page }) => {
	// Match the existing product-host smoke harness: only suppress Chromium's
	// normalized ResizeObserver notification, before Vite's error overlay sees it.
	await page.addInitScript(() => window.addEventListener("error", event => {
		if (event.message === "ResizeObserver loop completed with undelivered notifications." || event.message === "ResizeObserver loop limit exceeded") {
			event.preventDefault(); event.stopImmediatePropagation();
		}
	}, true));
	workspace = await mkdtemp(join(tmpdir(), "nimblings-flow-pause-"));
	await mkdir(output, { recursive: true });
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	const answersWhilePaused = test.info().title.includes("answers before Continue");
	questionRequests = 0;
	const graph = answersWhilePaused ? createGraphFixtureBuilder().start("start_1", "Start")
		.aiNode("pause_question_1", { label: "Deployment choice", context_mode: "fresh", initial_prompt: "PAUSE-QUESTIONNAIRE: Ask for a deployment choice." })
		.end("end_1", "End").edge("start_question", "start_1", "pause_question_1").edge("question_end", "pause_question_1", "end_1").build()
		: createGraphFixtureBuilder()
		.start("start_1", "Start")
		.shellNode("gate_1", { label: "Finish the current step", shell: "/bin/sh",
			command: `printf ready > ${quote(join(workspace, "entered"))}; while [ ! -f ${quote(join(workspace, "release"))} ]; do sleep 0.05; done; printf done`,
			timeout_ms: testTime(30_000),
		})
		.end("end_1", "End")
		.edge("start_gate", "start_1", "gate_1").edge("gate_end", "gate_1", "end_1").build();
	const adapter = new FakeProviderAdapter({ id: "fake-pause", scripts: [
		...(answersWhilePaused ? [
			{ script_id: "saved_answer", match: { provenance: { graph_node_id: "pause_question_1" }, contains_text: "PAUSE-SAVED-ANSWER" }, events: [{ kind: "tool_call_completed", tool_call: {
				tool_call_id: "pause_answer_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "The saved answer was read after Continue." },
			} }] } satisfies FakeProviderScript,
			{ script_id: "ask_question", match: { provenance: { graph_node_id: "pause_question_1" } }, events: [{ kind: "tool_call_completed", tool_call: {
				tool_call_id: "pause_question", tool_id: "tool:user.input_request", arguments_json: { questions: [{ id: "target", header: "Target", question: "Where should it deploy?", options: [
					{ label: "Staging", description: "Try it first." }, { label: "Production", description: "Ship it." },
				] }] },
			} }] } satisfies FakeProviderScript,
		] : []),
		{ script_id: "after_graph", match: { contains_text: graphName }, events: [{ kind: "text_delta", text: "The workflow is ready." }] },
		{ script_id: "create_graph", match: { contains_text: prompt }, events: [{ kind: "tool_call_completed", tool_call: {
			tool_call_id: "create_pause_graph", tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID,
			arguments_json: graphSourceArgs({ name: graphName,
				execution_profile: { rerun: "safe", recovery: "resume", reason: "Isolated pause acceptance." }, draft_graph: graph }),
		} }] },
	] });
	const stream = adapter.stream.bind(adapter);
	adapter.stream = async function* (input) {
		if (input.request.provenance?.graph_node_id === "pause_question_1") questionRequests++;
		yield* stream(input);
	};
	host = await startNimblingsWorkspaceServer({ workspaceRoot: workspace, globalConfigPath: join(workspace, "global.json"),
		skillUserHome: join(workspace, "home"), host: "127.0.0.1", port: 0, liveProviderCalls: false,
		modelAdapters: [adapter], model: { provider_id: adapter.id, model_id: "deterministic" },
		graphGeneratorModel: { provider_id: adapter.id, model_id: "deterministic" },
	});
	const proxy = await startViteProxy(host.url, "workspace");
	vite = proxy.server; baseUrl = proxy.baseUrl;
	await writeFile(join(output, `started-${test.info().title.replaceAll(/[^a-z0-9]/gi, "-")}.json`), JSON.stringify({
		pid: process.pid, workspace, product_url: host.url, web_url: baseUrl, live_provider_calls: false,
	}));
});

test.afterEach(async () => {
	if (workspace) await writeFile(join(workspace, "release"), "release");
	closeAllConnections(host?.listener.server);
	closeAllConnections(vite?.httpServer);
	try {
		const results = await Promise.allSettled([host?.close(), vite?.close()]);
		for (const result of results) if (result.status === "rejected") throw result.reason;
	} finally {
		await rm(workspace, { recursive: true, force: true });
		await writeFile(join(output, `stopped-${test.info().title.replaceAll(/[^a-z0-9]/gi, "-")}.json`), JSON.stringify({
			pid: process.pid, product_listener_closed: !host?.listener.server.listening,
			web_listener_closed: !vite?.httpServer?.listening, workspace_removed: !existsSync(workspace),
		}));
		host = undefined; vite = undefined;
	}
});

for (const theme of ["classic", "notebook"] as const) {
	test(`a questionnaire answers before Continue in ${theme}`, async ({ page }) => {
		await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
		await page.goto(`${baseUrl}/ui`);
		await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill(prompt);
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect(page.getByText("The workflow is ready.", { exact: true })).toBeVisible();
		await page.locator('.tree-title[data-tree-kind="graph"]', { hasText: graphName }).click();
		await page.getByRole("button", { name: "Run", exact: true }).click();
		await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
		const flowRun = page.locator(".flow-run-state-page");
		await expect(flowRun.getByRole("region", { name: "AINodes needing attention" })).toBeVisible();
		await page.getByRole("button", { name: "Pause Session", exact: true }).click();
		await expect(page.getByRole("button", { name: "Continue Session", exact: true })).toBeVisible();
		await flowRun.getByRole("region", { name: "AINodes needing attention" }).getByRole("button", { name: "Open conversation", exact: true }).click();
		const question = page.locator(".questionnaire-form");
		await expect(question).toBeVisible();
		await expect(question).toContainText("Click Answer to save your choices. If the Session is paused, use Continue Session to resume.");
		await expect(question).not.toContainText("Continue first");
		await page.screenshot({ path: join(output, `answer-form-paused-${theme}.png`) });
		await question.getByRole("radio", { name: "Other", exact: true }).check();
		await question.getByRole("textbox", { name: "Target: your answer", exact: true }).fill("PAUSE-SAVED-ANSWER");
		await question.getByRole("button", { name: "Answer", exact: true }).click();
		await expect(question).toHaveCount(0);
		await page.locator(".tab.tab-kind-flowrun").click();
		await expect(flowRun).toContainText("Answered questions (1)");
		await expect(page.getByRole("button", { name: "Continue Session", exact: true })).toBeVisible();
		expect(questionRequests).toBe(1);
		await page.screenshot({ path: join(output, `answer-paused-${theme}.png`) });
		await page.getByRole("button", { name: "Continue Session", exact: true }).click();
		await expect(flowRun.locator(".page-header .state-chip")).toHaveText("Execution completed");
		expect(questionRequests).toBe(2);
	});
	test(`Pause and Continue finish a real Flow in ${theme}`, async ({ page }) => {
		await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
		await page.goto(`${baseUrl}/ui`);
		await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
		await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill(prompt);
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect(page.getByText("The workflow is ready.", { exact: true })).toBeVisible({ timeout: testTime(20_000) });
		// Check a known theme-specific conversation style before capturing the
		// shared Flow controls, in addition to checking the selected theme name.
		const appearance = await page.getByText("The workflow is ready.", { exact: true }).evaluate(element => ({
			theme: document.documentElement.dataset.theme, font: getComputedStyle(element).fontFamily,
			paper: getComputedStyle(element.closest(".conversation-page")!).backgroundColor,
			mono: getComputedStyle(element.closest(".conversation-page")!).getPropertyValue("--font-mono"),
		}));
		if (theme === "notebook") expect(appearance.paper).toBe("rgb(255, 255, 255)");
		await writeFile(join(output, `appearance-${theme}.json`), JSON.stringify(appearance));
		await page.locator('.tree-title[data-tree-kind="graph"]', { hasText: graphName }).click();
		await page.getByRole("button", { name: "Run", exact: true }).click();
		await expect.poll(() => existsSync(join(workspace, "entered")), { timeout: testTime(20_000) }).toBe(true);
		// The Graph has the shared controls without opening its details or moving Run.
		await page.locator(".tab.tab-kind-graph").click();
		await expect(page.locator(".graph-runtime-strip").getByRole("button", { name: "Pause", exact: true })).toBeVisible();
		await expect(page.locator(".graph-runtime-strip").getByRole("button", { name: "Run", exact: true })).toBeVisible();
		const runningGraph = await captureGraphLayout(page, theme, "running");
		await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
		const flowPage = page.locator(".flow-run-state-page");
		const controls = flowPage.getByRole("region", { name: "FlowRun controls" });
		const pause = controls.getByRole("button", { name: "Pause", exact: true });
		await expect(pause).toBeVisible();
		await expect(pause.locator("svg.lucide-pause")).toBeVisible();
		await mkdir(screenshotRoot, { recursive: true });
		await page.screenshot({ path: join(output, `pause-${theme}.png`) });
		// A rejected command uses the same inline error surface as Continue.
		const pauseRoute = "**/sessions/*/flow-runs/*/pause";
		await page.route(pauseRoute, route => route.fulfill({ status: 409, contentType: "application/json",
			body: JSON.stringify({ status: "error", message: "Pause was rejected for the check." }),
		}));
		await pause.click();
		await expect(controls.locator(".command-error")).toContainText("Pause was rejected for the check.");
		await page.unroute(pauseRoute);
		const response = page.waitForResponse(value => value.url().endsWith("/pause") && value.request().method() === "POST");
		await pause.click();
		const accepted = await response;
		expect(accepted.status()).toBe(200);
		expect(accepted.request().postDataJSON()).toMatchObject({ client_command_id: expect.any(String), payload: {} });
		await expect(flowPage.locator(".page-header .state-chip")).toHaveText("pausing");
		await expect(pause).toHaveCount(0);
		await expect(controls.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
		await writeFile(join(workspace, "release"), "release");
		await expect(flowPage.locator(".page-header .state-chip")).toHaveText("paused", { timeout: testTime(20_000) });
		await page.locator(".tab.tab-kind-graph").click();
		await expect(page.locator(".graph-runtime-strip").getByRole("button", { name: "Continue", exact: true })).toBeVisible();
		await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
		await controls.getByRole("button", { name: "Continue", exact: true }).click();
		await expect(flowPage.locator(".page-header .state-chip")).toHaveText("Execution completed", { timeout: testTime(20_000) });
		await expect(pause).toHaveCount(0);
		await expect(controls.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
		await expect(controls.locator(".command-error")).toHaveCount(0);
		await page.locator(".tab.tab-kind-graph").click();
		await expect(page.locator(".graph-runtime-strip .state-chip")).toHaveText("succeeded");
		const doneGraph = await captureGraphLayout(page, theme, "done");
		const delta = Math.abs(doneGraph.canvas_top - runningGraph.canvas_top);
		await writeFile(join(output, `graph-jump-${theme}.json`), JSON.stringify({ running: runningGraph, done: doneGraph, delta }));
		expect(delta, "Graph canvas moves less than 8px when Flow controls disappear").toBeLessThan(8);
		expect(doneGraph.run_x).toBe(runningGraph.run_x);
		expect(doneGraph.details_x).toBe(runningGraph.details_x);
	});
}
