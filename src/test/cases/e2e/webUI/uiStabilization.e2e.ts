import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import { ORDERED_INPUT_PNG } from "../../../support/fixtures/orderedInput.support";
import {
	GRAPH_NAME,
	STABILIZATION_PROMPTS as prompts,
	StabilizationBrowserHarness,
} from "../../../support/harnesses/uiStabilizationBrowser";
import { testTime } from "../../../support/common/testTime";

const harness = new StabilizationBrowserHarness();
const placeholder = "Ask Captain anything, or describe a Graph you want";
const errors: string[] = [];
const consoleMessages: Array<{ type: string; text: string; url: string }> = [];
const failedRequests: Array<{ url: string; error: string | null }> = [];
test.use({ actionTimeout: testTime(15_000), navigationTimeout: testTime(30_000) });
test.describe.configure({ timeout: testTime(180_000) });
test.beforeAll(async () => {
	await harness.start();
});
test.afterAll(async () => {
	await harness.record("browser-diagnostics", {
		errors,
		consoleMessages,
		failedRequests,
	});
	await harness.stop();
});
test.beforeEach(async ({ page, browser }) => {
	await harness.browserEvidence(browser);
	page.on("pageerror", (error) => {
		if (
			![
				"ResizeObserver loop limit exceeded",
				"ResizeObserver loop completed with undelivered notifications.",
			].includes(error.message)
		)
			errors.push(error.message);
	});
	page.on("console", (message) =>
		consoleMessages.push({
			type: message.type(),
			text: message.text(),
			url: message.location().url,
		}),
	);
	page.on("requestfailed", (request) =>
		failedRequests.push({
			url: request.url(),
			error: request.failure()?.errorText ?? null,
		}),
	);
});
test.afterEach(async ({ page }, info) => {
	if (info.status !== info.expectedStatus)
		await harness.capture(page, "failure");
	expect(errors).toEqual([]);
	expect(
		consoleMessages.filter(
			(message) =>
				message.type === "error" &&
				!(
					(message.url.endsWith("/workspace/teammates") &&
						message.text ===
							"Failed to load resource: the server responded with a status of 409 (Conflict)") ||
					(message.url.endsWith("/captain-turns") &&
						message.text ===
							"Failed to load resource: net::ERR_CONNECTION_FAILED")
				),
		),
		"unexpected browser console errors",
	).toEqual([]);
	expect(
		failedRequests.filter(
			(request) =>
				request.error !== "net::ERR_ABORTED" &&
				!(
					request.url.endsWith("/captain-turns") &&
					request.error === "net::ERR_CONNECTION_FAILED"
				),
		),
		"unexpected failed browser transport",
	).toEqual([]);
});

async function capture(page: Page, name: string) {
	// This scenario never queues a FlowRun; an empty collapsed shell is noise too.
	await expect(page.locator(".session-graph-queue")).toHaveCount(0);
	const metrics = await harness.capture(page, name);
	expect(
		metrics.documentWidth,
		`${name}: document horizontal overflow`,
	).toBeLessThanOrEqual(metrics.width + 1);
	expect(metrics.overflowing, `${name}: panel horizontal overflow`).toEqual([]);
}
async function send(page: Page, text: string) {
	await page.getByPlaceholder(placeholder).fill(text);
	await page.getByRole("button", { name: "Send", exact: true }).click();
}
async function root(page: Page) {
	await page.locator(".tab-kind-captain").click();
	await expect(page.getByPlaceholder(placeholder)).toBeVisible();
}

test("real workspace, tools, Graph, and connection lifecycle", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 960 });
	await page.goto(harness.url);
	await expect(
		page.getByRole("heading", { name: "New conversation" }),
	).toBeVisible();
	await expect(page.locator(".agent-model-badge")).toContainText("Astra");
	expect(new URL(page.url()).searchParams.get("session")).toBeNull();
	expect(await harness.databaseFiles()).toEqual([]);
	await expect(
		page.getByRole("button", { name: "Send", exact: true }),
	).toBeDisabled();
	await expect(
		page.locator(".conversation-queue-panel,.conversation-guide-panel"),
	).toHaveCount(0);
	await page.getByPlaceholder(placeholder).fill(prompts.first);
	await page.locator('input[type="file"]').setInputFiles({
		name: "acceptance-pixel.png",
		mimeType: "image/png",
		buffer: ORDERED_INPUT_PNG,
	});
	await expect(page.getByAltText("Selected input attachment")).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Send", exact: true }),
	).toBeEnabled();
	await expect(page.getByText("Uploading…", { exact: true })).toHaveCount(0);

	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByLabel("Search settings").fill("Default agent effort");
	await page
		.getByLabel("Default agent effort", { exact: true })
		.selectOption("xhigh");
	// Appearance applies at once in this browser: it shows no Save/Apply and no unsaved-changes bar, even with a pending server edit.
	await page.getByLabel("Search settings").fill("");
	await page.locator(".settings-nav-item", { hasText: "Appearance" }).click();
	await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
	await expect(page.locator(".settings-save-bar")).toHaveCount(0);
	await expect(page.locator(".settings-runtime-status")).toHaveCount(0);
	// A search that finds only the theme stays browser-local too.
	await page.getByLabel("Search settings").fill("notebook");
	await expect(page.getByText("Saved in this browser")).toBeVisible();
	await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
	await expect(page.locator(".settings-save-bar")).toHaveCount(0);
	await expect(page.locator(".settings-runtime-status")).toHaveCount(0);
	await page.getByLabel("Search settings").fill("Default agent effort");
	await expect(page.locator(".settings-runtime-status")).toHaveCount(1);
	await expect(page.getByLabel("Default agent effort", { exact: true })).toHaveValue("xhigh");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Global settings · saved, not applied yet — Apply to use them in this project", {exact: true})).toBeVisible();
	await page.getByRole("button", { name: "Workspace", exact: true }).click();
	await expect(page.locator(".agent-model-effort")).toHaveText("High");
	expect(await harness.databaseFiles()).toEqual([]);
	await capture(page, "00-draft-saved-not-applied-wide");
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByRole("button", { name: "Apply", exact: true }).click();
	await expect(
		page.getByText(
			"Global settings · saved and applied",
		),
	).toBeVisible();
	await capture(page, "01-settings-applied-wide");
	await page.getByRole("button", { name: "Workspace", exact: true }).click();
	await expect(page.getByPlaceholder(placeholder)).toHaveValue(prompts.first);
	await expect(page.locator(".agent-model-badge")).toContainText("X High");
	await expect(page.getByAltText("Selected input attachment")).toBeVisible();
	await page.getByRole("button", { name: "Teammates", exact: true }).click();
	await page.getByRole("button", { name: "New teammate" }).click();
	await page
		.getByPlaceholder("Developer", { exact: true })
		.fill("Acceptance reviewer");
	await page
		.getByPlaceholder("Short capability summary", { exact: true })
		.fill("Reviews one local note.");
	await page
		.getByPlaceholder("Persona and operating instructions", { exact: true })
		.fill("Read the requested note and give a concise factual result.");
	await expect(page.locator(".teammate-editor")).not.toContainText(
		"System prompt",
	);
	await expect(page.locator(".teammate-editor")).toContainText("Inherit");
	await expect(page.locator(".teammate-editor")).toContainText("X High");
	await page.getByLabel("Max turns", { exact: true }).fill("7");
	await page.getByRole("button", { name: "Create", exact: true }).click();
	await expect(
		page.getByText("Teammate created.", { exact: true }),
	).toBeVisible();
	const teammates = await (
		await page.request.get(`${harness.url}/workspace/teammates`)
	).json();
	expect(teammates.teammates).toHaveLength(1);
	expect(teammates.teammates[0].teammate_id).toBeTruthy();
	expect(teammates.teammates[0].max_turns).toBe(7);
	await harness.record("workspace-teammate", teammates);
	await expect(page.getByLabel("Max turns", { exact: true })).toHaveValue("7");
	await page.getByLabel("Max turns", { exact: true }).fill("");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Teammate saved.", { exact: true })).toBeVisible();
	const resetTeammates = await (await page.request.get(`${harness.url}/workspace/teammates`)).json();
	expect(resetTeammates.teammates[0].teammate_id).toBe(teammates.teammates[0].teammate_id);
	expect(resetTeammates.teammates[0].max_turns).toBeUndefined();
	await expect(page.getByLabel("Max turns", { exact: true })).toHaveValue("");
	expect(await harness.databaseFiles()).toEqual([]);
	await harness.record("workspace-teammate-reset", resetTeammates);
	await capture(page, "01a-teammate-limit-inherited-wide");
	await page.getByRole("button", { name: "New teammate" }).click();
	await page
		.getByPlaceholder("Developer", { exact: true })
		.fill("Acceptance reviewer");
	await page
		.getByPlaceholder("Short capability summary", { exact: true })
		.fill("Duplicate name is rejected.");
	await page
		.getByPlaceholder("Persona and operating instructions", { exact: true })
		.fill("Duplicate test.");
	await page.getByRole("button", { name: "Create", exact: true }).click();
	await expect(page.locator(".teammate-editor .command-error")).toBeVisible();
	await capture(page, "02-character-unique-name-wide");
	await page.getByRole("button", { name: "Close Teammates" }).click();
	await page
		.getByRole("button", { name: "Session history", exact: true })
		.click();
	await expect(page.locator(".session-choice")).toHaveCount(0);
	await page.getByRole("button", { name: "Back to conversation" }).click();
	await expect(page.getByPlaceholder(placeholder)).toHaveValue(prompts.first);
	await expect(page.getByAltText("Selected input attachment")).toBeVisible();
	expect(await harness.databaseFiles()).toEqual([]);
	await capture(page, "03-draft-image-wide");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(
		page.getByText("The image and first message were accepted.", {
			exact: true,
		}),
	).toBeVisible();
	const sessionId = new URL(page.url()).searchParams.get("session");
	expect(sessionId).toBeTruthy();
	expect(await harness.databaseFiles()).toHaveLength(1);
	expect(
		harness.adapter.requests[0]?.request.input.some((item) =>
			item.content?.some((part) => part.type === "image"),
		),
	).toBe(true);
	await expect(
		page.locator(".conversation-queue-panel,.conversation-guide-panel"),
	).toHaveCount(0);

	await page
		.getByRole("button", { name: "Choose session", exact: true })
		.click();
	await page.getByRole("button", { name: /^Rename / }).click();
	await page.getByLabel("Session title").fill("Acceptance workspace history");
	await page.getByRole("button", { name: "Save name" }).click();
	await expect(page.locator(".session-choice")).toContainText(
		"Acceptance workspace history",
	);
	await capture(page, "04-history-renamed-wide");
	await page.locator(".session-choice").click();
	await send(page, prompts.tools);
	await expect(
		page.getByText(
			"The note is updated. The local search has no matches; the hosted search observation is recorded.",
			{ exact: true },
		),
	).toBeVisible();
	expect(await readFile(join(harness.workspace, "task-note.txt"), "utf8")).toBe(
		"Acceptance status: reviewed\n",
	);
	await expect(
		page.locator(".transcript-tool-row").filter({ hasText: "Search Grep" }),
	).toContainText("Empty");
	await expect(page.getByTestId("hosted-search-row")).toContainText(
		"Completed",
	);
	await expect(page.getByTestId("hosted-search-row")).toContainText(
		"acceptance workflow documentation",
	);
	const searchRow = page.getByTestId("hosted-search-row");
	await expect(searchRow).toHaveClass(/transcript-tool-row/);
	await expect(searchRow).not.toHaveAttribute("open");
	await searchRow.locator("summary").click();
	await expect(searchRow).toHaveAttribute("open", "");
	await expect(searchRow.locator(".hosted-search-detail")).toBeVisible();
	await capture(page, "05-hosted-search-expanded-wide");
	await searchRow.locator("summary").press("Enter");
	await expect(searchRow).not.toHaveAttribute("open");

	const updateRow = page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Update file" });
	await updateRow.getByRole("button", { name: /^Expand / }).click();
	await expect(updateRow).toContainText("reviewed");
	await expect(
		updateRow.getByRole("status", { name: "1 additions, 1 deletions" }),
	).toBeVisible();
	await capture(page, "05-file-update-detail-wide");
	await root(page);
	await send(page, prompts.agent);
	await expect(
		page.getByText("The unnamed Agent completed its inspection.", {
			exact: true,
		}),
	).toBeVisible();
	await page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Read task-note.txt and report its current status." })
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	await expect(
		page.getByText("Unnamed Agent inspected the actual task note.", {
			exact: true,
		}),
	).toBeVisible();
	await expect(
		page.getByText("The image and first message were accepted.", {
			exact: true,
		}),
	).toHaveCount(0);
	await capture(page, "06-unnamed-agent-conversation-wide");
	await root(page);
	await send(page, prompts.graph);
	await expect(
		page.getByText("The acceptance workflow is ready for review.", {
			exact: true,
		}),
	).toBeVisible();
	const graphCreate = page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Create Graph" });
	await graphCreate
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	const graphCreateDetail = page.getByTestId("graph-create-detail");
	await expect(
		graphCreateDetail.getByRole("region", { name: "JSON value" }),
	).toBeVisible();
	await graphCreateDetail.getByRole("button", { name: "View source" }).click();
	await expect(page.getByTestId("graph-create-detail")).toContainText(
		'"source"',
	);
	await expect(page.getByTestId("graph-create-detail")).not.toContainText(
		"Structured result",
	);
	const submittedGraph = harness.adapter.outputs.find(
		({ event }) =>
			event.kind === "tool_call_completed" &&
			event.tool_call.tool_id === "tool:graph.create",
	)?.event;
	if (submittedGraph?.kind !== "tool_call_completed")
		throw new Error("Actual Graph Create response is missing.");
	expect(
		JSON.parse(
			await page.getByTestId("graph-create-detail").locator("code").innerText(),
		),
	).toEqual(submittedGraph.tool_call.arguments_json);
	await capture(page, "07-graph-create-json-wide");
	await root(page);
	await page.getByPlaceholder(placeholder).fill(prompts.update);
	await page.locator('input[type="file"]').setInputFiles({
		name: "retained-across-tabs.png",
		mimeType: "image/png",
		buffer: ORDERED_INPUT_PNG,
	});
	await expect(
		page.getByRole("button", { name: "Send", exact: true }),
	).toBeEnabled();
	await page
		.locator(".tree-title")
		.filter({ hasText: GRAPH_NAME })
		.first()
		.click();
	await expect(page.getByTestId("graph-canvas")).toBeVisible();
	await page.getByRole("button", { name: "zoom in" }).click();
	const transform = await page
		.locator(".react-flow__viewport")
		.getAttribute("style");
	await page.locator('.react-flow__node[data-id="review_1"]').click();
	await expect(page.locator(".react-flow__viewport")).toHaveAttribute(
		"style",
		transform ?? "",
	);
	await root(page);
	await expect(page.getByPlaceholder(placeholder)).toHaveValue(prompts.update);
	await expect(page.getByAltText("Selected input attachment")).toBeVisible();
	await send(page, prompts.update);
	await expect(
		page.getByText("The same Graph now has its revised preview.", {
			exact: true,
		}),
	).toBeVisible();
	await page.locator(".tab-kind-graph").click();
	await expect(page.locator(".tab-kind-graph")).toHaveCount(1);
	// The revision lives in the Graph details, collapsed by default under the strip.
	await expect(page.locator(".graph-runtime-details")).toContainText(
		"V2",
	);
	await expect(
		page.locator('.react-flow__node[data-id="review_1"]'),
	).toContainText("Revised review");
	await page.getByRole("button", { name: "Run", exact: true }).click();
	await expect(page.locator(".tab.active.tab-kind-graph")).toBeVisible();
	await expect(page.locator(".graph-runtime-strip")).toContainText(
		"succeeded",
		{ timeout: testTime(25_000) },
	);
	await capture(page, "08-graph-latest-run-wide");
	await page.locator('.react-flow__node[data-id="review_1"]').click();
	await page
		.getByRole("button", { name: "Open conversation", exact: true })
		.click();
	await expect(page.locator(".conversation-page:visible")).toContainText(
		"Acceptance Graph completed through a real AINode.",
	);
	await capture(page, "09-ainode-result-wide");
	await page
		.locator(".tree-title")
		.filter({ hasText: /^FlowRun 1$/ })
		.click();
	await expect(page.locator(".page-header .state-chip")).toContainText(
		"Execution completed",
	);
	await capture(page, "10-flow-completed-wide");
	// Restore a fixed revision using the actual browser-local tab record; server
	// identity, Graphs, runs and results still come only from the real runtime.
	await page.evaluate((id) => {
		const key = `nimblings.graphWorkspace:${id}`;
		const state = JSON.parse(sessionStorage.getItem(key) ?? "{}");
		if (state.tabs?.length !== 1) throw new Error("Expected one real Graph tab");
		state.tabs[0].graph_mode = "version";
		delete state.tabs[0].graph_flow_run_id;
		state.active_graph_id = state.tabs[0].graph_id;
		sessionStorage.setItem(key, JSON.stringify(state));
	}, sessionId);
	await page.reload();
	await expect(page.locator(".graph-runtime-details")).toContainText("Fixed revision");
	const fixedVersion = await page.locator(".graph-runtime-page").getAttribute("data-graph-version-id");
	await page.getByRole("button", { name: "Run", exact: true }).click();
	await expect(page.locator(".graph-runtime-strip")).toContainText("FlowRun 2");
	await expect(page.locator(".graph-runtime-strip")).toContainText("succeeded");
	await expect(page.locator(".graph-runtime-details")).toContainText("Fixed revision");
	await root(page);
	await send(page, prompts.rerun);
	await expect(page.getByText("Captain started another run of the same saved revision.", { exact: true })).toBeVisible();
	await expect(page.locator(".tab.active.tab-kind-captain")).toBeVisible();
	await page.locator(".tab-kind-graph").click();
	await expect(page.locator(".graph-runtime-strip")).toContainText("FlowRun 3");
	await expect(page.locator(".graph-runtime-strip")).toContainText("succeeded");
	await expect(page.locator(".graph-runtime-details")).toContainText("Fixed revision");
	await expect(page.locator(".graph-runtime-page")).toHaveAttribute("data-graph-version-id", fixedVersion ?? "");
	await capture(page, "10a-fixed-revision-new-captain-run-wide");
	await page.reload();
	await expect(page.locator(".graph-runtime-details")).toContainText("Fixed revision");
	await expect(page.locator(".graph-runtime-strip")).toContainText("FlowRun 3");
	await root(page);
	await send(page, prompts.stream);
	await expect(
		page.getByText("Visible streamed answer for the quiet-window check.", {
			exact: true,
		}),
	).toBeVisible();
	await expect(page.getByTestId("turn-activity")).toHaveCount(0);
	await expect(page.getByTestId("turn-activity")).toContainText(
		"Waiting for more output",
		{ timeout: testTime(6000) },
	);
	await capture(page, "11-stream-quiet-wide");
	await page
		.getByRole("button", { name: "Pause Session", exact: true })
		.click();
	await expect(page.getByTestId("turn-activity")).toContainText("Pausing");
	harness.adapter.finishStream();
	await expect(page.getByTestId("turn-activity")).toContainText("Paused");
	await expect(
		page.getByRole("button", { name: "Continue Session", exact: true }),
	).toBeEnabled();
	await capture(page, "12-paused-wide");
	await page
		.getByRole("button", { name: "Continue Session", exact: true })
		.click();
	await send(page, prompts.retry);
	await expect(page.locator("[data-network-episode]")).toHaveCount(1);
	await expect(page.locator("[data-network-episode]")).toContainText(
		"1 attempt",
	);
	await expect(page.locator(".managed-queue-list")).toHaveCount(0);
	await capture(page, "13-model-retry-wide");
	await page.locator("[data-network-episode]").scrollIntoViewIfNeeded();
	await capture(page, "13a-model-retry-line-wide");
	await page.getByRole("button", { name: "Retry now", exact: true }).click();
	await expect(
		page.getByText("The same accepted turn recovered.", { exact: true }),
	).toBeVisible();
	await expect(page.locator("[data-network-episode]")).toHaveCount(0);
	let failDelivery = true;
	await page.route("**/captain-turns", async (route) => {
		if (failDelivery && route.request().method() === "POST")
			await route.abort("connectionfailed");
		else await route.continue();
	});
	await send(page, prompts.delivery);
	await expect(page.locator(".conversation-queue-panel")).toContainText(
		prompts.delivery,
	);
	await expect(page.locator("[data-network-episode]")).toHaveCount(1);
	await capture(page, "14-pending-delivery-wide");
	await page.locator("[data-network-episode]").scrollIntoViewIfNeeded();
	await capture(page, "14a-pending-delivery-line-wide");
	failDelivery = false;
	await expect(
		page.getByText("The retained browser message arrived once.", {
			exact: true,
		}),
	).toBeVisible({ timeout: testTime(15_000) });
	await page.unroute("**/captain-turns");
	await expect(page.locator("[data-network-episode]")).toHaveCount(0);
	await expect(page.locator(".conversation-queue-panel")).toHaveCount(0);
	await page.reload();
	await root(page);
	// A reload reads the newest Turns that fill the screen; the search is in an earlier Turn, read on scrolling up.
	await expect.poll(async () => {
		await page.locator(".conversation-history-viewport").first().evaluate((element) => {
			element.scrollTop = 0;
			element.dispatchEvent(new Event("scroll"));
		});
		return page.getByTestId("hosted-search-row").count();
	}, { timeout: testTime(15_000), intervals: [200] }).toBeGreaterThan(0);
	await expect(page.getByTestId("hosted-search-row")).toContainText(
		"acceptance workflow documentation",
	);
	await page.setViewportSize({ width: 1000, height: 700 });
	await capture(page, "15-captain-reloaded-narrow");
	await page
		.locator(".tree-title")
		.filter({ hasText: GRAPH_NAME })
		.first()
		.click();
	await capture(page, "16-graph-narrow");
	const db = harness.host?.getSessionDb(sessionId ?? "");
	if (!db)
		throw new Error(
			"Published Session database unavailable for read-only provenance.",
		);
	await harness.record("runtime-provenance", {
		session_id: sessionId,
		model_calls: db.sqlite.prepare("SELECT * FROM model_calls").all(),
		tools: db.sqlite.prepare("SELECT * FROM tool_invocations").all(),
		turns: db.sqlite.prepare("SELECT * FROM turns").all(),
		conversations: db.sqlite.prepare("SELECT * FROM conversations").all(),
	});
	expect(
		harness.adapter.requests.filter((item) =>
			item.request.input
				.filter((entry) => entry.role_hint === "user")
				.at(-1)
				?.text.includes(prompts.delivery),
		),
	).toHaveLength(1);
});
