import { diagnoseViteFixtureClose } from "../../../support/e2e/viteFixtureClose";
import { graphSourceArgs } from "../../../support/builders/graphSource";
import { readScenarioFlow, assertScenarioFlowPresentation } from "../../../support/e2e/scenarioCurrentPresentation.support";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { appServerForwardPlugin } from "../../../../launcher/appServerForward";

import {
	type StartedNimblingsWorkspaceServer,
	startNimblingsWorkspaceServer,
} from "../../../../server";
import { CAPTAIN_GRAPH_CREATE_TOOL_ID } from "../../../../turnLoop";
import { FakeProviderAdapter, type FakeProviderEvent } from "../../../support/fakes/modelProviderFake";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import {
	appendE2eRuntimeEvidence,
	captureE2eBrowserCoverage,
	e2eCoverageVitePlugins,
	e2eCoverageViteServerOptions,
	writeE2eProcessCoverage,
} from "../../../support/coverage/e2eCoverage.support";
import { testTime } from "../../../support/common/testTime";
import { CAPTAIN_AVATAR_IDS, NIMBLING_AVATAR_IDS, captainAvatarId, nimblingAvatarId } from "../../../../webUI/components/identityAvatarPolicy";

const PROVIDER_ID = "fake-product-smoke";
const MODEL_ID = "deterministic";
const CAPTAIN_PROMPT =
	"Create the product smoke graph with AI execution and visible final output.";
const SECOND_CAPTAIN_PROMPT =
	"Create a distinct second product smoke graph with a revised AI and output.";
const WEB_TOOL_PROMPT = "Find the opening hours and open the visitor information page.";
const WEB_QUERY = "planetarium opening hours and free exhibits";
const WEB_URL = "https://example.com/planetarium/visit";
const WEB_SOURCE_TITLE = "Planetarium visitor information";
const WEB_PAGE_TEXT = "The planetarium opens at ten.";
const AVATAR_PROMPT = "Open a Session to choose portraits.";
const CODE_PROMPT = "Show the sample functions in C++ and Emacs Lisp.";
const CODE_EXAMPLES = [
	{ language: "cpp", code: "int main() { return 0; }", keyword: "return" },
	{ language: "elisp", code: '(defun greet () "hello")', keyword: "defun" },
];
const WEB_TOOL_CALLS: FakeProviderEvent[] = [
	{ kind: "tool_call_completed", tool_call: {
		tool_call_id: "call_visitor_search", tool_id: "tool:web.search",
		arguments_json: { query: WEB_QUERY },
	} },
	{ kind: "tool_call_completed", tool_call: {
		tool_call_id: "call_visitor_fetch", tool_id: "tool:web.fetch",
		arguments_json: { url: WEB_URL },
	} },
];
const AI_PROMPT = "Produce the deterministic product-host smoke final output.";
const SECOND_AI_PROMPT =
	"Produce the deterministic second-revision product-host smoke final output.";
const FINAL_OUTPUT = "PRODUCT_HOST_SMOKE_FINAL_OUTPUT";
const SECOND_FINAL_OUTPUT = "PRODUCT_HOST_SMOKE_SECOND_FINAL_OUTPUT";
const FIRST_GRAPH_NAME = "Product smoke graph";
const SECOND_GRAPH_NAME = "Second product smoke graph";
const RUN_OUTPUT_DIR = resolve(
	process.cwd(),
	process.env.NIMBLINGS_TEST_OUTPUT_DIR?.trim() ||
		join(
			"artifacts/test-runs",
			process.env.NIMBLINGS_TEST_RUN_ID?.trim() ||
				`product-host-smoke-${process.pid}`,
		),
);
const EVIDENCE_DIR = join(RUN_OUTPUT_DIR, "product-host-smoke");

const WEBUI_HTML = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="UTF-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1.0" />
		<link rel="icon" href="data:," />
		<title>Nimblings product-host smoke</title>
	</head>
	<body>
		<div id="root"></div>
		<script type="module" src="/src/webUI/main.tsx"></script>
	</body>
</html>`;

const smokeGraph = createGraphFixtureBuilder()
	.start("start_1", "Start")
	.aiNode("smoke_ai_1", {
		context_mode: "fresh",
		label: "Smoke AI",
		initial_prompt: AI_PROMPT,
	})
	.outputNode("final_output_1", { label: "Final output" })
	.end("end_1", "End")
	.edge("e_start_ai", "start_1", "smoke_ai_1")
	.edge("e_ai_output", "smoke_ai_1", "final_output_1")
	.edge("e_output_end", "final_output_1", "end_1")
	.build();

const secondSmokeGraph = createGraphFixtureBuilder()
	.start("start_2", "Second start")
	.aiNode("smoke_ai_2", {
		context_mode: "fresh",
		label: "Second revision AI",
		initial_prompt: SECOND_AI_PROMPT,
	})
	.outputNode("final_output_2", { label: "Second revision output" })
	.end("end_2", "Second end")
	.edge("e_second_start_ai", "start_2", "smoke_ai_2")
	.edge("e_second_ai_output", "smoke_ai_2", "final_output_2")
	.edge("e_second_output_end", "final_output_2", "end_2")
	.build();

let workspaceRoot: string | undefined;
let productHost: StartedNimblingsWorkspaceServer | undefined;
let viteServer: ViteDevServer | undefined;
let baseUrl = "";

type BrowserDiagnostics = {
	pageErrors: string[];
	consoleErrors: string[];
};

const browserDiagnosticsByPage = new WeakMap<Page, BrowserDiagnostics>();

test.beforeEach(async ({ page, browser }) => {
	const browserSession = await browser.newBrowserCDPSession();
	try {
		await writeFile(join(EVIDENCE_DIR, "browser-processes.json"), JSON.stringify(await browserSession.send("SystemInfo.getProcessInfo"), null, 2));
	} finally {
		await browserSession.detach();
	}
	const diagnostics: BrowserDiagnostics = { pageErrors: [], consoleErrors: [] };
	browserDiagnosticsByPage.set(page, diagnostics);
	page.on("pageerror", (error) => {
		if (!isNormalizedResizeObserverMessage(error.message)) {
			diagnostics.pageErrors.push(error.message);
		}
	});
	page.on("console", (message) => {
		if (
			message.type() === "error" &&
			!isNormalizedResizeObserverMessage(message.text())
		) {
			diagnostics.consoleErrors.push(message.text());
		}
	});
	await page.addInitScript(() => {
		const normalizedMessages = new Set([
			"ResizeObserver loop limit exceeded",
			"ResizeObserver loop completed with undelivered notifications.",
		]);
		window.addEventListener(
			"error",
			(event) => {
				if (normalizedMessages.has(event.message)) {
					event.preventDefault();
					event.stopImmediatePropagation();
				}
			},
			true,
		);
	});
});

test.afterEach(async ({ page }) => {
	await captureE2eBrowserCoverage(page);
	const diagnostics = browserDiagnosticsByPage.get(page);
	expect(
		diagnostics?.pageErrors ?? [],
		"unexpected browser page errors",
	).toEqual([]);
	expect(
		diagnostics?.consoleErrors ?? [],
		"unexpected browser console errors",
	).toEqual([]);
});

test.beforeAll(async () => {
	workspaceRoot = await mkdtemp(join(tmpdir(), "nimblings-product-host-smoke-"));
	const adapter = new FakeProviderAdapter({
		id: PROVIDER_ID,
		scripts: [
			{ script_id: "avatar_session", match: { contains_text: AVATAR_PROMPT }, events: [{ kind: "text_delta", text: "Session ready." }] },
			{
				script_id: "syntax_highlight_examples",
				match: { contains_text: CODE_PROMPT },
				events: [{
					kind: "text_delta",
					text: CODE_EXAMPLES.map(({ language, code }) => "```" + language + "\n" + code + "\n```").join("\n\n"),
				}],
			},
			{
				script_id: "product_host_smoke_second_ai_completion",
				match: { contains_text: WEB_SOURCE_TITLE, provenance: { graph_node_id: "smoke_ai_2" } },
				events: [{ kind: "tool_call_completed", tool_call: {
					tool_call_id: "call_product_host_smoke_second_complete",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: SECOND_FINAL_OUTPUT },
				} }],
			},
			{
				script_id: "product_host_smoke_second_ai_web",
				match: { contains_text: SECOND_AI_PROMPT, provenance: { graph_node_id: "smoke_ai_2" } },
				events: WEB_TOOL_CALLS,
			},
			{
				script_id: "web_tool_followup",
				match: { contains_text: WEB_SOURCE_TITLE },
				events: [{ kind: "text_delta", text: "I checked the visitor information." }],
			},
			{
				script_id: "web_tool_calls",
				match: { contains_text: WEB_TOOL_PROMPT },
				events: WEB_TOOL_CALLS,
			},
			{
				script_id: "product_host_smoke_ai_completion",
				match: {
					contains_text: AI_PROMPT,
					provenance: { graph_node_id: "smoke_ai_1" },
				},
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "call_product_host_smoke_complete",
							tool_id: "tool:ai_node.complete",
							arguments_json: { text: FINAL_OUTPUT },
						},
					},
				],
			},
			{
				script_id: "product_host_smoke_second_graph_followup",
				match: { contains_text: SECOND_GRAPH_NAME },
				events: [
					{
						kind: "text_delta",
						text: "I prepared the requested second workflow for review.",
					},
				],
			},
			{
				script_id: "product_host_smoke_second_graph",
				match: { contains_text: SECOND_CAPTAIN_PROMPT },
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "call_product_host_smoke_second_graph_create",
							tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID,
							arguments_json: graphSourceArgs({
								name: SECOND_GRAPH_NAME,
								execution_profile: {
									rerun: "safe",
									recovery: "restart",
									reason:
										"The deterministic smoke workflow can restart safely.",
								},
								draft_graph: JSON.parse(JSON.stringify(secondSmokeGraph)),
							}),
						},
					},
				],
			},
			{
				script_id: "product_host_smoke_graph_followup",
				match: { contains_text: FIRST_GRAPH_NAME },
				events: [
					{
						kind: "text_delta",
						text: "I prepared the first workflow for review.",
					},
				],
			},
			{
				script_id: "product_host_smoke_graph",
				match: { contains_text: CAPTAIN_PROMPT },
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "call_product_host_smoke_graph_create",
							tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID,
							arguments_json: graphSourceArgs({
								name: FIRST_GRAPH_NAME,
								execution_profile: {
									rerun: "safe",
									recovery: "restart",
									reason:
										"The deterministic smoke workflow can restart safely.",
								},
								draft_graph: JSON.parse(JSON.stringify(smokeGraph)),
							}),
						},
					},
				],
			},
		],
	});

	const webDistDir = process.env.NIMBLINGS_TEST_WEB_DIST;
	productHost = await startNimblingsWorkspaceServer({
		webDistDir,
		workspaceRoot,
		globalConfigPath: join(workspaceRoot, "global.json"),
		skillUserHome: join(workspaceRoot, "home"),
		host: "127.0.0.1",
		port: 0,
		liveProviderCalls: false,
		modelAdapters: [adapter],
		model: { provider_id: PROVIDER_ID, model_id: MODEL_ID },
		graphGeneratorModel: { provider_id: PROVIDER_ID, model_id: MODEL_ID },
		webSearchBackend: {
			async search({ query }) {
				expect(query).toBe(WEB_QUERY);
				return { backend: "fixture", results: [{ title: WEB_SOURCE_TITLE, url: WEB_URL }] };
			},
		},
		webFetchRuntime: {
			dnsResolver: { async resolve() { return [{ address: "93.184.216.34", family: 4 }]; } },
			transport: {
				async request({ url, address }) {
					expect(url.href).toBe(WEB_URL);
					return {
						statusCode: 200,
						headers: { "content-type": ["text/plain"] },
						peerAddress: address.address,
						body: (async function* () { yield Buffer.from(WEB_PAGE_TEXT); })(),
						close() {},
					};
				},
			},
		},
	});
	const vite = webDistDir ? undefined : await startViteProxy(productHost.url);
	viteServer = vite?.server;
	baseUrl = vite?.baseUrl ?? productHost.url;
	await mkdir(EVIDENCE_DIR, { recursive: true });
	await writeFile(
		join(EVIDENCE_DIR, "runtime-started.json"),
		JSON.stringify(
			{
				pid: process.pid,
				product_host_url: productHost.url,
				web_url: baseUrl,
				workspace_root: workspaceRoot,
				live_provider_calls: false,
			},
			null,
			2,
		),
	);
	await appendE2eRuntimeEvidence({
		kind: "started",
		pid: process.pid,
		product_host_process_pid: process.pid,
		vite_process_pid: viteServer ? process.pid : undefined,
		listener_process_model: vite
			? "Product host and Vite listeners run in the Playwright test worker"
			: "Product host serves the packaged WebUI and API on one port",
		product_host_url: productHost.url,
		web_url: baseUrl,
		vite_requested_port: vite?.requestedPort,
		vite_strict_port: vite?.strictPort,
		vite_dynamic_port_allocated: vite?.strictPort,
		workspace_root: workspaceRoot,
	});
});

test.afterAll(async () => {
	closeAllConnections(viteServer?.httpServer);
	closeAllConnections(productHost?.listener.server);
	const closeResults = await Promise.allSettled([
		viteServer?.close(),
		productHost?.close(),
	]);
	const closeErrors = closeResults.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	await writeFile(
		join(EVIDENCE_DIR, "runtime-stopped.json"),
		JSON.stringify(
			{
				pid: process.pid,
				product_host_url: productHost?.url,
				web_url: baseUrl,
				workspace_root: workspaceRoot,
				listeners_closed:
					closeErrors.length === 0 &&
					!viteServer?.httpServer?.listening &&
					!productHost?.listener.server.listening,
				close_error_count: closeErrors.length,
			},
			null,
			2,
		),
	);
	let coverageError: unknown;
	try {
		await writeE2eProcessCoverage();
	} catch (error) {
		coverageError = error;
	}
	let evidenceError: unknown;
	try {
		await appendE2eRuntimeEvidence({
			kind: "stopped",
			pid: process.pid,
			product_host_process_pid: process.pid,
			vite_process_pid: viteServer ? process.pid : undefined,
			product_host_url: productHost?.url,
			web_url: baseUrl,
			workspace_root: workspaceRoot,
			listeners_closed: true,
			coverage_written: coverageError === undefined,
		});
	} catch (error) {
		evidenceError = error;
	} finally {
		if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
	}
	if (coverageError) throw coverageError;
	if (evidenceError) throw evidenceError;
	if (closeErrors.length)
		throw new AggregateError(closeErrors, "Product smoke cleanup failed");
});

test("workspace Teammate avatar edits persist to the definition file without a Session", async ({ page }) => {
	await page.goto(`${baseUrl}/ui`);
	await page.getByRole("button", { name: "Teammates", exact: true }).click();
	await page.getByRole("button", { name: "New teammate", exact: true }).click();
	const editor = page.locator(".teammate-editor");
	await editor.getByLabel("Name", { exact: false }).fill("Builder avatar");
	await editor.getByLabel("Description", { exact: false }).fill("Builds reliable systems");
	await editor.getByLabel("Prompt", { exact: false }).fill("Implement carefully");
	const picker = page.locator(".teammate-icon-picker");
	await picker.locator("summary").click();
	await picker.getByRole("radio", { name: "Ant", exact: true }).check();
	const creation = page.waitForResponse(response => new URL(response.url()).pathname === "/workspace/teammates" && response.request().method() === "POST");
	await page.getByRole("button", { name: "Create", exact: true }).click();
	const created = await (await creation).json();
	expect(created.status).toBe("completed");
	expect(new URL(page.url()).searchParams.get("session")).toBeNull();
	if (!workspaceRoot || !created.teammate_id) throw new Error("Missing owned Teammate file coordinates");
	const file = join(workspaceRoot, ".nimblings", "teammates", `${created.teammate_id}.md`);
	expect(await readFile(file, "utf8")).toContain("icon: ant");
	await page.reload();
	await page.getByRole("button", { name: "Teammates", exact: true }).click();
	await expect(picker.locator("summary .identity-avatar")).toHaveAttribute("data-avatar-id", "ant");
	await picker.locator("summary").click();
	await picker.getByRole("radio", { name: "Owl", exact: true }).check();
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Teammate saved.", { exact: true })).toBeVisible();
	expect(await readFile(file, "utf8")).toContain("icon: owl");
	await expect(picker.locator("summary .identity-avatar")).toHaveAttribute("data-avatar-id", "owl");
	await picker.scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "workspace-teammate-icon.png") });
});

async function openNewConversation(page: Page) {
	await page.goto(`${baseUrl}/ui`);
	await page.getByRole("banner").getByRole("button", { name: "New conversation", exact: true }).click();
}

for (const theme of ["classic", "notebook"]) {
	test(`shows Web tool targets before expanding them (${theme})`, async ({ page }) => {
		await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
		await openNewConversation(page);
		await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill(WEB_TOOL_PROMPT);
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect(page.getByText("I checked the visitor information.")).toBeVisible();
		await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
		await expectWebToolTargets(page);
	});
}

async function expectWebToolTargets(scope: Page | Locator) {
	for (const [label, target, detail] of [
		["Web Search", WEB_QUERY, WEB_SOURCE_TITLE],
		["Web Fetch", WEB_URL, WEB_PAGE_TEXT],
	]) {
		const row = scope.locator('.transcript-tool-row[data-tool-outcome="success"]').filter({ hasText: target });
		await expect(row.locator(".tool-primary")).toHaveText(target);
		await expect(row.locator(".tool-primary")).toBeVisible();
		await expect(row).toHaveAttribute("data-expanded", "false");
		await row.getByRole("button", { name: `Expand ${label}`, exact: true }).click();
		await expect(row.locator(".transcript-tool-detail")).toContainText(detail);
		await row.getByRole("button", { name: `Collapse ${label}`, exact: true }).click();
	}
}

test("highlights C++ and Emacs Lisp code fences", async ({ page }) => {
	await openNewConversation(page);
	await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill(CODE_PROMPT);
	await page.getByRole("button", { name: "Send", exact: true }).click();
	for (const { language, code, keyword } of CODE_EXAMPLES) {
		const body = page.locator(`[data-streamdown="code-block-body"][data-language="${language}"]`);
		await expect(body.locator("code")).toHaveText(code);
		await expect(body.getByText(keyword, { exact: true })).toHaveAttribute("style", /--sdm-c:\s*#[a-f\d]/i);
	}
});

test("persists Captain and Nimbling portraits with the Session", async ({ page }) => {
	await page.setViewportSize({ width: 720, height: 900 });
	await openNewConversation(page);
	await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill(AVATAR_PROMPT);
	await page.getByRole("button", { name: "Send", exact: true }).click();
	const captain = page.locator('[data-tree-person="captain"] .identity-avatar');
	const captainTab = page.locator(".tab-kind-captain .identity-avatar");
	await expect(captainTab).toBeVisible();
	const sessionId = new URL(page.url()).searchParams.get("session")!;
	const captainAutomatic = captainAvatarId(sessionId);
	const captainChoice = CAPTAIN_AVATAR_IDS.find(id => id !== captainAutomatic)!;
	await expect(captain).toHaveAttribute("data-avatar-id", captainAutomatic);

	const activeConversation = page.locator(".conversation-page:visible");
	const picker = page.locator(".agent-avatar-picker:visible");
	const openPicker = async () => {
		const details = page.getByRole("button", { name: "Details", exact: true, expanded: false });
		await details.click();
		await picker.locator("summary").click();
	};
	const automatic = picker.getByRole("button", { name: "Automatic", exact: true });
	await openPicker();
	const captainOptions = picker.getByRole("group", { name: "Captain avatar" });
	await expect(captainOptions.getByRole("button")).toHaveCount(CAPTAIN_AVATAR_IDS.length);
	await captainOptions.getByRole("button", { name: `Portrait ${CAPTAIN_AVATAR_IDS.indexOf(captainChoice) + 1}`, exact: true }).click();
	await expect(captain).toHaveAttribute("data-avatar-id", captainChoice);
	await expect(captainTab).toHaveAttribute("data-avatar-id", captainChoice);

	await page.getByRole("button", { name: /^New Nimbling$/i }).click();
	const nimblingRow = page.locator('[data-tree-kind="nimbling"]');
	const nimbling = page.locator('[data-tree-person="nimbling"] .identity-avatar');
	await expect(nimbling).toBeVisible();
	await expect(activeConversation).toHaveAttribute("data-conversation-id", /^conversation_(?!captain$)/);
	const nimblingId = (await activeConversation.getAttribute("data-conversation-id"))!;
	const nimblingAutomatic = nimblingAvatarId(nimblingId);
	const nimblingChoice = NIMBLING_AVATAR_IDS.find(id => id !== nimblingAutomatic)!;
	await expect(nimbling).toHaveAttribute("data-avatar-id", nimblingAutomatic);
	await openPicker();
	const nimblingOptions = picker.getByRole("group", { name: "Nimbling avatar" });
	await expect(nimblingOptions.getByRole("button")).toHaveCount(NIMBLING_AVATAR_IDS.length);
	await nimblingOptions.getByRole("button", { name: `Portrait ${NIMBLING_AVATAR_IDS.indexOf(nimblingChoice) + 1}`, exact: true }).click();
	await expect(nimbling).toHaveAttribute("data-avatar-id", nimblingChoice);
	await expect(page.getByRole("tab", { selected: true }).locator(".identity-avatar")).toHaveAttribute("data-avatar-id", nimblingChoice);

	await page.evaluate(() => localStorage.clear());
	await page.reload();
	await expect(captain).toHaveAttribute("data-avatar-id", captainChoice);
	await expect(captainTab).toHaveAttribute("data-avatar-id", captainChoice);
	await expect(nimbling).toHaveAttribute("data-avatar-id", nimblingChoice);
	await nimblingRow.click();
	await openPicker();
	await expect(picker.locator("summary .identity-avatar")).toHaveAttribute("data-avatar-id", nimblingChoice);
	await automatic.click();
	await expect(nimbling).toHaveAttribute("data-avatar-id", nimblingAutomatic);
	await expect(captain).toHaveAttribute("data-avatar-id", captainChoice);
	await page.getByRole("tab", { name: /^Captain/ }).click();
	await openPicker();
	await automatic.click();
	await expect(captain).toHaveAttribute("data-avatar-id", captainAutomatic);
	await expect(captainTab).toHaveAttribute("data-avatar-id", captainAutomatic);
});

test("resets Session UI and runs two coherent product-host graphs", async ({
	page,
}) => {
	test.setTimeout(testTime(90_000));
	await Promise.all([
		mkdir(join(EVIDENCE_DIR, "screenshots"), { recursive: true }),
		mkdir(join(EVIDENCE_DIR, "dom-snapshots"), { recursive: true }),
	]);
	await page.setViewportSize({ width: 1200, height: 800 });
	await openNewConversation(page);
	await expect(
		page.getByRole("heading", { name: "New conversation" }),
	).toBeVisible();
	expect(new URL(page.url()).searchParams.get("session")).toBeNull();
	await expect(
		page.getByPlaceholder("Ask Captain anything, or describe a Graph you want"),
	).toBeFocused();
	await page.getByRole("button", { name: "Teammates", exact: true }).click();
	await expect(
		page.getByRole("heading", { name: "Teammate definitions" }),
	).toBeVisible();
	await page.getByRole("button", { name: "Close Teammates" }).click();
	await page
		.getByRole("button", { name: "New conversation", exact: true })
		.click();
	expect(new URL(page.url()).searchParams.get("session")).toBeNull();
	const captainComposer = page.getByPlaceholder(
		"Ask Captain anything, or describe a Graph you want",
	);
	await expect(captainComposer).toBeVisible();
	await expect(captainComposer).toHaveValue("");
	await expect(page.locator(".tab")).toHaveCount(0);
	await expect(page.locator(".tab.tab-kind-teammates")).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "Send", exact: true }),
	).toBeDisabled();
	await expect(
		page.getByRole("button", { name: "Run", exact: true }),
	).toHaveCount(0);
	await expect(
		page.getByText("Execution event log", { exact: true }),
	).toHaveCount(0);
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "product-host-session-reset.png"),
	});

	await captainComposer.fill(CAPTAIN_PROMPT);
	await page.getByRole("button", { name: "Send" }).click();
	await expect(
		page.getByText("I prepared the first workflow for review."),
	).toBeVisible();
	const activeSessionId = new URL(page.url()).searchParams.get("session");
	expect(activeSessionId).toMatch(/^session_/);
	expect([...new URL(page.url()).searchParams.keys()]).toEqual(["session"]);
	await expect(page.locator(".tab.active.tab-kind-captain")).toHaveCount(1);
	const firstGraphCreate = page
		.locator('.transcript-tool-row[data-tool-outcome="success"]')
		.filter({ hasText: "Create Graph" });
	await expect(firstGraphCreate).toHaveCount(1);
	await expect(firstGraphCreate.locator(".tool-main")).toHaveText(FIRST_GRAPH_NAME);
	await page.locator(".tree-title", { hasText: FIRST_GRAPH_NAME }).click();

	// The revision lives in the Graph details, collapsed by default under the strip.
	await expect(page.locator(".graph-runtime-details")).toContainText(
		"V1",
	);
	await expect(page.locator("[data-testid='graph-canvas']")).toBeVisible();
	await expect(
		page.locator(".react-flow__node", { hasText: "Smoke AI" }),
	).toBeVisible();
	await expect(
		page.locator(".react-flow__node", { hasText: "Final output" }),
	).toBeVisible();
	await expect(page.locator(".tab.tab-kind-graph")).toHaveCount(1);
	await expect(page.locator(".graph-command-card")).not.toContainText("Hash");

	await page.getByRole("button", { name: "Run", exact: true }).click();
	await expect(page.locator(".tab.active.tab-kind-graph")).toBeVisible();
	await expect(page.locator(".graph-runtime-strip")).toContainText(
		"succeeded",
		{ timeout: testTime(20_000) },
	);

	await page.locator(".tree-title", { hasText: FIRST_GRAPH_NAME }).click();
	await page.getByRole("button", { name: "Run", exact: true })
		.click();
	await expect(page.locator(".tab.active.tab-kind-graph")).toBeVisible();
	await expect(page.locator(".graph-runtime-strip")).toContainText(
		"succeeded",
		{ timeout: testTime(20_000) },
	);
	await expect(
		page.locator(".tree-title", { hasText: /^FlowRun 2$/ }),
	).toBeVisible();

	await page.locator(".tree-title", { hasText: /^FlowRun 2$/ }).click();
	const flowRunId = (await page.locator(".tree-title", { hasText: /^FlowRun 2$/ }).getAttribute("data-tree-item-id"))?.replace(/^flow-run:/, "");
	expect(flowRunId).toBeTruthy();
	const flowRun = await readScenarioFlow(page, baseUrl, activeSessionId!, flowRunId!);
	await assertScenarioFlowPresentation(page, flowRun);
	await expect(page.locator(".tab.tab-kind-graph")).toHaveCount(1);

	await page.locator(".tab.tab-kind-captain").click();
	await captainComposer.fill(SECOND_CAPTAIN_PROMPT);
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(
		page.getByText("I prepared the requested second workflow for review."),
	).toBeVisible();
	await expect(
		page.locator('.transcript-tool-row[data-tool-outcome="success"]').filter({
			hasText: "Create Graph",
		}),
	).toHaveCount(2);
	await page.locator(".tree-title", { hasText: SECOND_GRAPH_NAME }).click();

	// The revision lives in the Graph details, collapsed by default under the strip.
	await expect(page.locator(".graph-runtime-details")).toContainText(
		"V1",
	);
	await expect(page.locator(".graph-runtime-strip")).not.toContainText(
		"succeeded",
	);
	await expect(page.locator(".graph-runtime-strip")).not.toContainText(
		"FlowRun",
	);
	// The preview's command card is in the Graph details: open them to see it, then close.
	await page.getByRole("button", { name: "Graph details" }).click();
	await expect(page.locator(".graph-command-card")).toBeVisible();
	await page.getByRole("button", { name: "Graph details" }).click();
	await expect(
		page.getByRole("button", { name: "Run", exact: true }),
	).toBeEnabled();
	await expect(
		page.locator(".react-flow__node", { hasText: "Second revision AI" }),
	).toBeVisible();
	await expect(
		page.locator(".react-flow__node", { hasText: "Second revision output" }),
	).toBeVisible();
	await expect(
		page.locator(".react-flow__node", { hasText: "Smoke AI" }),
	).toHaveCount(0);
	await expect(
		page.locator(".react-flow__node", { hasText: "Final output" }),
	).toHaveCount(0);
	await expect(page.locator(".graph-command-card")).not.toContainText("Hash");
	await expect(page.locator(".tab.tab-kind-graph")).toHaveCount(2);
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "product-host-second-preview.png"),
	});

	await page.getByRole("button", { name: "Run", exact: true }).click();
	await expect(page.locator(".tab.active.tab-kind-graph")).toBeVisible();
	await expect(page.locator(".graph-runtime-strip")).toContainText(
		"succeeded",
		{ timeout: testTime(20_000) },
	);
	await expect(page.locator(".tab.active.tab-kind-graph")).toBeVisible();
	await expect(page.locator(".tab.tab-kind-graph")).toHaveCount(2);
	await expect(page.locator(".graph-runtime-strip")).toContainText("succeeded");
	await expect(page.locator(".graph-command-card")).toHaveCount(0);
	await expect(
		page.locator(".react-flow__node", { hasText: "Second revision AI" }),
	).toBeVisible();
	await expect(
		page.locator(".react-flow__node", { hasText: "Second revision output" }),
	).toBeVisible();
	await expect(
		page.locator(".react-flow__node", { hasText: "Smoke AI" }),
	).toHaveCount(0);

	await page
		.locator(".react-flow__node", { hasText: "Second revision AI" })
		.click();
	await page.getByRole("button", { name: "Open conversation" }).click();
	// The node opens its exact Conversation in a tab named after the node.
	await expect(page.locator(".tab.active")).toContainText("Second revision AI");
	const aiConversation = page.locator(".conversation-page:visible");
	await expect(aiConversation).toBeVisible();
	await expect(aiConversation).not.toContainText(
		"No owning conversation is available yet",
	);
	await expect(aiConversation).not.toContainText("Model call");
	await expect(aiConversation).not.toContainText("Policy");
	await expect(aiConversation).not.toContainText("AINode complete");
	await expect(aiConversation).toContainText(SECOND_FINAL_OUTPUT);
	await expectWebToolTargets(aiConversation);
	await expect(aiConversation).not.toContainText("No messages yet.");
	// The node has ended: its room line and node composer are gone, so nothing goes into the ended node.
	await expect(aiConversation.locator(".conversation-room-notice")).toHaveCount(0);
	await expect(aiConversation.locator(".ordered-conversation-composer")).toHaveCount(0);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "product-host-smoke-ai-node.png"),
	});

	// The AINode NodeRun opens in its own tab; return through the Graph's tab.
	await page
		.getByRole("tab", { name: new RegExp(`^${SECOND_GRAPH_NAME}`) })
		.click();
	await page
		.locator(".react-flow__node", { hasText: "Second revision AI" })
		.click();
	await expect(page.locator(".graph-inspector")).not.toContainText(
		"Model call",
	);
	await expect(page.locator(".graph-inspector")).not.toContainText("Policy");
	await expect(
		page.getByRole("button", { name: "Open node operation" }),
	).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "Open conversation" }),
	).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"product-host-smoke-ai-inspector.png",
		),
	});

	await page.locator(".tab-kind-graph").filter({hasText: SECOND_GRAPH_NAME}).click();
	await page.getByRole("button", { name: "Close inspector" }).click();
	await page
		.locator(".react-flow__node", { hasText: "Second revision output" })
		.click();
	await expect(page.locator(".graph-inspector-row", { hasText: "Outputs" }).locator("dd")).toHaveText("1");
	await expect(page.getByRole("region", { name: "Node result" })).toContainText(SECOND_FINAL_OUTPUT);

	const finalUrl = new URL(page.url());
	expect([...finalUrl.searchParams.keys()]).toEqual(["session"]);
	expect(finalUrl.searchParams.get("session")).toBe(activeSessionId);
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "product-host-smoke.png"),
	});

	await page.setViewportSize({ width: 1000, height: 700 });
	await expect(page.locator(".tab.active .tab-label")).toHaveText(
		SECOND_GRAPH_NAME,
	);
	await page.locator("[data-testid='graph-canvas']").scrollIntoViewIfNeeded();
	await expect(page.locator(".graph-inspector")).toBeVisible();
	const compactOutput = page.getByRole("region", { name: "Node result" });
	await compactOutput.scrollIntoViewIfNeeded();
	await expect(compactOutput).toBeVisible();
	await expect(compactOutput).toContainText(SECOND_FINAL_OUTPUT);
	await expectElementCenterUncovered(page.locator(".graph-inspector"));
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"product-host-second-revision-compact.png",
		),
	});
	await writeFile(
		join(
			EVIDENCE_DIR,
			"dom-snapshots",
			"product-host-second-revision-compact.html",
		),
		await page.locator("#root").innerHTML(),
		"utf8",
	);
});

async function expectElementCenterUncovered(locator: Locator) {
	await expect(locator).toBeVisible();
	const uncovered = await locator.evaluate((element) => {
		const rect = element.getBoundingClientRect();
		const x = Math.min(
			window.innerWidth - 1,
			Math.max(0, rect.left + rect.width / 2),
		);
		const y = Math.min(
			window.innerHeight - 1,
			Math.max(0, rect.top + rect.height / 2),
		);
		const hit = document.elementFromPoint(x, y);
		return hit === element || (hit ? element.contains(hit) : false);
	});
	expect(uncovered).toBe(true);
}

async function waitForStablePaint(page: Page) {
	await page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				setTimeout(() => {
					requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
				}, 75);
			}),
	);
}

async function startViteProxy(appServerUrl: string): Promise<{
	server: ViteDevServer;
	baseUrl: string;
	requestedPort: number;
	strictPort: boolean;
}> {
	const coveragePort = await e2eCoverageViteServerOptions();
	const server = await createViteServer({
		configFile: false,
		root: process.cwd(),
		optimizeDeps: { entries: ["src/webUI/main.tsx"] },
		cacheDir: join(EVIDENCE_DIR, `vite-cache-${process.pid}`),
		plugins: [
			{
				name: "nimblings-product-host-smoke-entry",
				configureServer(vite) {
					vite.middlewares.use(async (request, response, next) => {
						const path = request.url?.split("?")[0];
						if (path !== "/" && path !== "/ui") {
							next();
							return;
						}
						response.statusCode = 200;
						response.setHeader("Content-Type", "text/html; charset=utf-8");
						response.setHeader("Cache-Control", "no-store");
						try {
							const html = await vite.transformIndexHtml(
								request.url ?? "/ui",
								WEBUI_HTML,
							);
							response.end(html);
						} catch (error) {
							next(error);
						}
					});
				},
			},
			react(),
			appServerForwardPlugin({ target: appServerUrl, prefixes: ["/workspace", "/settings", "/sessions", "/auth"], keepHost: ["/workspace", "/settings", "/sessions", "/auth"] }),
			...e2eCoverageVitePlugins(),
		],
		server: {
			hmr: false,
			host: "127.0.0.1",
			...coveragePort,
			watch: {
				ignored: ["**/artifacts/test-runs/**"],
			},
		},
	});
	diagnoseViteFixtureClose(server, "product-host-smoke");
	await server.listen();
	const address = server.httpServer?.address();
	if (!isAddressInfo(address)) {
		await server.close();
		throw new Error("Vite server did not bind.");
	}
	return {
		server,
		baseUrl: `http://127.0.0.1:${address.port}`,
		requestedPort: coveragePort.port,
		strictPort: "strictPort" in coveragePort,
	};
}

function isAddressInfo(value: unknown): value is AddressInfo {
	return typeof value === "object" && value !== null && "port" in value;
}

function isNormalizedResizeObserverMessage(message: string): boolean {
	return (
		message === "ResizeObserver loop limit exceeded" ||
		message === "ResizeObserver loop completed with undelivered notifications."
	);
}

function closeAllConnections(server: unknown): void {
	const close = (server as { closeAllConnections?: () => void } | undefined)
		?.closeAllConnections;
	if (typeof close === "function") close.call(server);
}
