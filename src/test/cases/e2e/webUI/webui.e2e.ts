import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { drainRoutes, test } from "../../../support/e2e/browserTest";
import type {
	ConversationPageDTO,
} from "../../../../server";
import { serverPushSchema } from "../../../../core";
import { modelTextStreamId } from "../../../../webUI/data/liveModelText";
import { captureE2eBrowserCoverage } from "../../../support/coverage/e2eCoverage.support";
import {
	AGENT_CONVERSATION_ID,
	agentConversation,
	ROOT_ELEMENT_ID,
	AI_NODE_RUN_ID,
	AI_TURN_ID,
	baseUrl,
	bottomScrollDistance,
	CREATED_TEAMMATE_ID,
	commandByType,
	EVIDENCE_DIR,
	expectBrowserConsoleErrors,
	expectElementCenterUncovered,
	expectResourceConsoleErrors,
	expectUniqueWebCommandIds,
	FLOW_RUN_ID,
	fixtureState,
	GENERIC_FAILURE_MESSAGE,
	GRAPH_ID,
	GRAPH_NAME,
	GRAPH_PREVIEW_DIAGNOSTIC,
	GRAPH_PREVIEW_HASH,
	GRAPH_PREVIEW_ID,
	GRAPH_VERSION_ID,
	INPUT_REQUEST_ID,
	openAINodeHarness,
	openFlowRun,
	orderedCommandText,
	publishFlowTimelineUpdated,
	publishCaptainConversationUpdated,
	publishTargetUpdated,
	CAPTAIN_CONVERSATION_ID,
	RUNTIME_A_OUTPUT,
	resetInteractionFixtureState,
	shellOperationDetail,
	SECOND_GRAPH_ID,
	SECOND_GRAPH_NAME,
	SESSION_ID,
	STORAGE_SESSION_ID,
	STORAGE_CAPTAIN_CONVERSATION_ID,
	serverPushBus,
	startStorageBackedWebUi,
	waitForCommand,
	waitForStablePaint,
	writeDomSnapshot,
	writeGraphMetrics,
	registerWebUiHarnessLifecycle,
	AI_NODE_PAGE,
	AI_NODE_TAB,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { testTime } from "../../../support/common/testTime";

registerWebUiHarnessLifecycle();

/**
 * The node's Conversation once the node is over: no room line and no node composer, so nothing can
 * be sent into the ended node any more (a message there is ordinary chat with the agent).
 */
async function expectNodeRoomLeft(page: Page) {
	const conversation = page.locator(AI_NODE_PAGE);
	await expect(conversation).toBeVisible();
	await expect(conversation.locator(".conversation-room-notice")).toHaveCount(0);
	await expect(conversation.locator(".ordered-conversation-composer")).toHaveCount(0);
	await expect(conversation).not.toHaveAttribute("data-graph-node-id", "plan_graph");
}

async function expectAINodeReadOnly(
	page: Page,
	label: string,
	tone: "success" | "warning" | "danger",
) {
	const notice = page.locator("div.ai-node-composer[role='status']");
	await expect(notice).toHaveAttribute("aria-label", label);
	await expect(notice).toContainText("read-only");
	await expect(notice).toHaveClass(new RegExp(`\\b${tone}\\b`));
	if (tone !== "success") {
		await expect(notice).not.toHaveClass(/\bsuccess\b/);
	}
	await expect(page.locator("form.ai-node-composer")).toHaveCount(0);
	await expect(notice.getByRole("textbox")).toHaveCount(0);
	await expect(notice.getByRole("button")).toHaveCount(0);
}

/** The details of a node's latest step, picked on the FlowRun timeline. */
const OPEN_CONVERSATION = /^Open (this attempt's )?conversation$/;
async function openStep(page: Page, label: string) {
	const row = page.locator(".flow-chart-row").filter({ has: page.locator(".flow-chart-label", { hasText: label }) });
	await row.locator(".flow-chart-seg").last().click();
	const detail = page.locator(".flow-step-detail");
	await expect(detail.locator(".flow-step-title")).toHaveText(label);
	return detail;
}

for (const theme of ["classic", "notebook"]) test(`renders current Session, FlowRun, operation and Graph contracts against AppServer routes (${theme})`, async ({
	page,
}) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await page.goto(`${baseUrl}/ui?tab=leaked&selection=ignored`);
	await expect.poll(() => new URL(page.url()).search).toBe("");
	await page
		.getByRole("button", { name: "Session history", exact: true })
		.click();
	await expect(
		page.getByRole("heading", { name: "Session history" }),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: /^Captain conversation/ }),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: /^Previous planning pass/ }),
	).toBeVisible();
	await page.getByPlaceholder("Search history").fill("previous");
	await expect(
		page.getByRole("button", { name: /^Previous planning pass/ }),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: /^Captain conversation/ }),
	).toHaveCount(0);
	await page.getByPlaceholder("Search history").fill("");
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "session-picker.png"),
		fullPage: true,
	});
	await page.getByRole("button", { name: /^Captain conversation/ }).click();
	await expect
		.poll(() => new URL(page.url()).search)
		.toBe(`?session=${SESSION_ID}`);
	await expect(page.getByText("Captain request accepted")).toBeVisible();
	await expect(
		page.locator(
			".conversation-turn > .avatar, .conversation-avatar, .message-avatar",
		),
	).toHaveCount(0);
	await expect(
		page.locator(".conversation-turn.user .message-agent-name"),
	).toHaveCount(0);
	await expect(
		page.locator(".conversation-turn.assistant .message-agent-name"),
	).toHaveCount(0);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "captain-conversation.png"),
	});
	await writeDomSnapshot(page, "captain-conversation.html");

	const url = new URL(page.url());
	expect([...url.searchParams.keys()]).toEqual(["session"]);
	expect(url.searchParams.get("session")).toBe(SESSION_ID);

	await expect(page.getByText("Graphs", { exact: true })).toBeVisible();
	await expect(page.getByText(GRAPH_NAME, { exact: true })).toBeVisible();
	await expect(
		page.getByText(SECOND_GRAPH_NAME, { exact: true }),
	).toBeVisible();
	await expect(page.locator('[data-tree-item-id="agents"]')).toHaveCount(0);
	await expect(page.getByText("Background", { exact: true })).toBeVisible();
	await expect(page.locator('[data-tree-item-id="process:operation_shell_ready"]')).toBeVisible();
	await expect(page.getByText("Hidden persona")).toBeVisible();
	await expect(page.getByText("Completed file read")).toHaveCount(0);
	await expect(page.getByText("Output projection artifact")).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Run$/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Pause$/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Resume$/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Cancel$/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Confirm$/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Submit$/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Stop shell$/ })).toHaveCount(
		0,
	);

	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	await expect(page.locator(".flow-run-state-page")).toBeVisible();
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	await expect(page.locator(".tab.tab-kind-flowrun")).toHaveCount(1);
	await expect(page.locator(".tab.tab-kind-flowrun .tab-label")).toHaveText(
		GRAPH_NAME,
	);
	await expect(page.locator(".tab.tab-kind-flowrun .tab-type")).toHaveText(
		"FlowRun 1",
	);
	await expect(page.locator(".timeline-row, .flow-event-history")).toHaveCount(
		0,
	);
	// The timeline has one step per visit; its bars carry the visit.
	const visitIds = await page.locator(".flow-chart-seg[data-visit-id]").evaluateAll((bars) =>
		[...new Set(bars.map((bar) => bar.getAttribute("data-visit-id")))]);
	expect(visitIds).toEqual(expect.arrayContaining([AI_NODE_RUN_ID, "node_run_shell", "node_run_final_output"]));
	await page
		.locator(".main-panel")
		.screenshot({
			path: join(EVIDENCE_DIR, "screenshots", "flowrun-progress.png"),
		});
	await writeDomSnapshot(page, "flowrun-progress.html");
	await (await openStep(page, "Run shell check"))
		.getByRole("button", { name: "Open operation" })
		.click();
	await expect(page.locator(".operation-detail-header h2")).toHaveText(
		"Shell readiness check",
	);
	await expect(page.locator(".operation-detail-page .shell-command-code")).toHaveText("bun run status");
	await expect(
		page.getByRole("heading", { name: "Result", exact: true }),
	).toHaveCount(0);
	await expect(page.getByText("server ready").first()).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "operation-detail.png"),
	});
	await writeDomSnapshot(page, "operation-detail.html");

	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	const graphCanvas = page.locator("[data-testid='graph-canvas']");
	await expect(graphCanvas).toBeVisible();
	await expect(
		page.locator(".graph-node-title", { hasText: "Plan graph" }),
	).toBeVisible();
	await expect(graphCanvas.locator('.graph-node[role="button"]')).toHaveCount(
		0,
	);
	await expect(
		graphCanvas.getByRole("group", { name: "Plan graph" }),
	).toBeVisible();
	await expect(
		page.locator(".graph-node-title", { hasText: "Policy guard" }),
	).toHaveCount(0);
	await expect(page.getByText("Guard detail")).toHaveCount(0);
	await expect(
		page
			.locator(".react-flow__node", { hasText: "Run start" })
			.locator(".graph-port"),
	).toHaveCount(0);
	await expect(page.getByText("Agent work", { exact: true })).toHaveCount(0);
	await expect(page.getByText("AINode", { exact: true })).toBeVisible();
	await page
		.locator(".react-flow__node", { hasText: "Plan graph" })
		.locator(".graph-port.out")
		.click();
	await expect(
		page.getByRole("heading", { name: "Output guard" }),
	).toBeVisible();
	await expect(page.locator(".graph-inspector h3")).toHaveText(
		"Output guard · Plan graph",
	);
	await page.getByRole("button", { name: "Close inspector" }).click();
	await page
		.locator(".react-flow__node", { hasText: "Run shell check" })
		.locator(".graph-port.in")
		.click();
	await expect(
		page.getByRole("heading", { name: "Input guard" }),
	).toBeVisible();
	await waitForStablePaint(page);
	await graphCanvas.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "graph-area.png"),
	});
	await writeGraphMetrics(page);

	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "read-only-webui.png"),
	});
	await writeDomSnapshot(page, "read-only-webui.html");
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

test("inspects exact tasks, Guard stages, and previous Flow attempts", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.inspectorAudit = true;
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	const plan = page.locator(".react-flow__node", { hasText: "Plan graph" });
	await expect(plan).toBeVisible();
	await waitForStablePaint(page);
	await plan.click();
	const inspector = page.locator(".graph-inspector");
	await expect(inspector).toContainText("Inspect the existing HTTP service");
	await expect(inspector.locator(".ai-node-task pre")).toBeHidden();
	// The task sits in the Inspector's Task tab (the Inspector opens on Result).
	await inspector.getByRole("tab", { name: "Task", exact: true }).click();
	await inspector.locator(".ai-node-task > summary").click();
	await expect(inspector).toContainText("Exact Snapshot task ending.");
	await expect(inspector).not.toContainText("Full task is unavailable");
	await inspector.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "inspector-full-snapshot-task.png"),
	});
	// The task sits in the Inspector's Task tab (the Inspector opens on Result).
	await inspector.getByRole("tab", { name: "Task", exact: true }).click();
	await inspector.locator(".ai-node-task > summary").click();
	await expect(inspector.locator(".ai-node-task pre")).toBeHidden();
	await inspector.getByRole("button", { name: "Close inspector" }).click();
	await plan.locator(".graph-port.in").click();
	await expect(
		inspector.locator(".graph-inspector-heading .state-chip"),
	).toHaveText("passed");
	await expect(
		inspector
			.locator(".graph-inspector-row")
			.filter({ hasText: "Checks · run" }),
	).toContainText("2");
	await inspector.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "inspector-input-guard.png"),
	});
	await inspector.getByRole("button", { name: "Close inspector" }).click();
	await plan.locator(".graph-port.out").click();
	await expect(
		inspector.locator(".graph-inspector-heading .state-chip"),
	).toHaveText("failed");
	await expect(
		inspector
			.locator(".graph-inspector-row")
			.filter({ hasText: "Checks · run" }),
	).toContainText("1");
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	await expect(page.locator(".flow-event-history")).toHaveCount(0);
	const visit = await openStep(page, "Plan graph");
	await expect(visit.locator(".flow-attempt-dot")).toHaveCount(2);
	const previous = visit.locator('[data-node-run-id="node_run_plan_previous"]');
	await expect(previous).toHaveAttribute("data-lifecycle-status", "succeeded");
	await expect(previous).toContainText("Succeeded");
	await expect(
		visit.locator(`[data-node-run-id="${AI_NODE_RUN_ID}"]`),
	).toHaveAttribute("data-lifecycle-status", "waiting_input");
	await expect(visit).toContainText("Repair · attempt 2");
	await visit.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "inspector-previous-attempt.png"),
	});
	await writeDomSnapshot(page, "inspector-previous-attempt.html");
	// The visit opens the exact attempt's Conversation (Run/Attempt are read in the Inspector above).
	await visit.getByRole("button", { name: OPEN_CONVERSATION }).click();
	await expect(page.locator(`${AI_NODE_PAGE}`)).toBeVisible();
	await expect(page.locator(`${AI_NODE_TAB}.active`)).toContainText("Plan graph");
});

test("opens a preview-only Graph and runs its exact confirmed Snapshot", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.previewOnly = true;
	fixtureState.inspectorAudit = true;
	fixtureState.captainPromptSubmitted = true;
	fixtureState.flowStatus = "succeeded";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const row = page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`);
	await expect(row).toHaveCount(1);
	await row.click();
	const graph = page.locator(".graph-runtime-page");
	await expect(graph).toContainText("Preview B plan");
	const graphTab = page.getByRole("tab", {
		name: new RegExp(`^${GRAPH_NAME}(?: · (?:working|waiting|paused|ended))?$`),
	});
	await expect(graphTab).toHaveAttribute("aria-selected", "true");
	const graphTabId = await graphTab.getAttribute("id");
	expect(graphTabId).toBeTruthy();
	await page.reload();
	await expect(graphTab).toHaveCount(1);
	await expect(graphTab).toHaveAttribute("id", graphTabId!);
	await expect(graphTab).toHaveAttribute("aria-selected", "true");
	await expect(graph).toContainText("Preview B plan");
	await page
		.getByRole("button", { name: "Pause Session", exact: true })
		.click();
	await waitForCommand("session.pause");
	await expect(
		page.getByRole("button", { name: "Continue Session", exact: true }),
	).toBeEnabled();
	await expect(graphTab).toHaveCount(1);
	await expect(graphTab).toHaveAttribute("aria-selected", "true");
	await expect(graph).toContainText("Preview B plan");
	await page
		.getByRole("button", { name: "Continue Session", exact: true })
		.click();
	await waitForCommand("session.continue");
	await expect(
		page.getByRole("button", { name: "Pause Session", exact: true }),
	).toBeEnabled();
	await expect(graphTab).toHaveCount(1);
	await expect(graphTab).toHaveAttribute("id", graphTabId!);
	await expect(graphTab).toHaveAttribute("aria-selected", "true");
	await expect(graph).toContainText("Preview B plan");
	await expect(
		graph.locator(".graph-node-title", { hasText: "Plan graph" }),
	).toHaveCount(0);
	await page.screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"preview-retained-session-refresh.png",
		),
	});

	await graph
		.locator(".react-flow__node", { hasText: "Preview B plan" })
		.click();
	const inspector = graph.locator(".graph-inspector");
	// The task sits in the Inspector's Task tab (the Inspector opens on Result).
	await inspector.getByRole("tab", { name: "Task", exact: true }).click();
	await inspector.locator(".ai-node-task > summary").click();
	await expect(inspector).toContainText("Exact Preview task ending.");
	await expect(inspector).not.toContainText("Exact Snapshot task ending.");
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "preview-only-graph-full-task.png"),
	});
	await graph.getByRole("button", { name: "Run", exact: true }).click();
	await waitForCommand("graph_version.run");
	const confirmation = commandByType("graph_preview.confirm");
	expect(confirmation.params).toEqual({ sessionId: SESSION_ID });
	expect(confirmation.payload).toMatchObject({
		graph_id: GRAPH_ID,
		preview_id: GRAPH_PREVIEW_ID,
		preview_hash: GRAPH_PREVIEW_HASH,
	});
	expect(commandByType("graph_version.run").params).toEqual({
		sessionId: SESSION_ID,
		graphVersionId: GRAPH_VERSION_ID,
	});
	await expect(graph).toBeVisible();
	await expect(graphTab).toHaveAttribute("aria-selected", "true");
	await expect(row).toHaveCount(1);
	await row.click();
	await expect(
		graph.locator(".graph-node-title", { hasText: "Plan graph" }),
	).toBeVisible();
	await expect(
		graph.locator(".graph-node-title", { hasText: "Preview B plan" }),
	).toHaveCount(0);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "preview-confirmed-graph.png"),
	});
});

test("routes FlowRun details from authoritative graph node kinds", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.showDetailRouting = true;
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openFlowRun(page);

	const shellRow = await openStep(page, "Run shell check");
	await expect(shellRow.getByRole("button", { name: "Open operation" })).toBeVisible();
	const outputRow = await openStep(page, "Finish");
	await expect(outputRow.getByRole("button", { name: "Open operation" })).toHaveCount(0);
	const aiRow = await openStep(page, "Plan graph");
	await expect(aiRow.getByRole("button", { name: OPEN_CONVERSATION })).toBeVisible();
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"flowrun-authoritative-routing.png",
		),
	});

	await aiRow.getByRole("button", { name: OPEN_CONVERSATION }).click();
	// An AINode opens its exact Conversation, in a tab named after the node.
	await expect(
		page.locator(`${AI_NODE_TAB}.active .tab-label`),
	).toHaveText("Plan graph");
	await expect(page.locator(`${AI_NODE_PAGE}`)).toBeVisible();
	const aiTabCount = await page.locator(".tab.tab-kind-agent").count();

	await page.locator(".tab.tab-kind-flowrun").click();
	await (await openStep(page, "Run shell check"))
		.getByRole("button", { name: "Open operation" })
		.click();
	await expect(
		page.locator(".tab.active.tab-kind-operation .tab-label"),
	).toHaveText("Run shell check operation");
	await expect(
		page.locator(".operation-detail-page .page-header h2"),
	).toHaveText("Shell readiness check");
	await expect(page.locator(".operation-detail-page .shell-command-code")).toHaveText("bun run status");
	await expect(page.locator(".tab.tab-kind-captain .tab-label")).toBeVisible();
	await expect(
		page.locator(".tab.tab-kind-captain .tab-family-icon"),
	).toHaveCount(0);
	await expect(page.locator(".tab.tab-kind-flowrun .tab-type")).toHaveText(
		"FlowRun 1",
	);
	await expect(page.locator(".tab.tab-kind-operation .tab-type")).toHaveText(
		"Operation",
	);
	expect(await page.locator(".tab.tab-kind-agent").count()).toBe(aiTabCount);
	await expect(
		page.locator(".tab.tab-kind-agent", { hasText: "Final output" }),
	).toHaveCount(0);
});

test("renders AINode replies and expands tools inline without model or policy rows", async ({
	page,
}) => {
	test.setTimeout(testTime(45_000));
	resetInteractionFixtureState();
	fixtureState.showFileChangeOperations = true;
	fixtureState.showAiConversationRuntime = true;
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	// The node's conversation page has no initial task or context block: those are read in the Graph Inspector.
	await expect(page.locator(`${AI_NODE_PAGE} .ai-node-task, ${AI_NODE_PAGE} .ai-node-context`)).toHaveCount(0);
	await expect(
		page.getByText("Inspect the current headers first."),
	).toBeVisible();
	await expect(
		page.getByText("Run the focused verification next."),
	).toBeVisible();
	const queuedGuidance = page.getByRole("region", { name: "Queued inputs" });
	await expect(
		queuedGuidance.getByText("Preserve the public API."),
	).toBeVisible();
	await expect(queuedGuidance.locator(".captain-queue-position")).toHaveText("1");
	await expect(
		page.getByText("Skip the obsolete dependency change."),
	).toHaveCount(0);
	await expect(page.locator("[data-queue-status]")).toHaveCount(0);
	await queuedGuidance.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "ai-node-guidance-queued.png"),
	});
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"ai-node-prompt-context-queue-1200x800.png",
		),
	});
	await writeDomSnapshot(page, "ai-node-prompt-context-queue.html");
	await expect(page.locator(`${AI_NODE_PAGE}`)).toContainText(
		"QA PASS. Eight actual complete untruncated File reads",
	);
	const reply = page.locator(
		'.conversation-turn[data-item-id="message_agent"]',
	);
	await expect(reply.locator(".message-agent-name")).toHaveCount(0);
	await expect(
		page.locator(
			".conversation-turn > .avatar, .conversation-avatar, .message-avatar",
		),
	).toHaveCount(0);
	await expect(reply).toContainText(
		"9a46b9fb609cf43680889b870975cf01d41ff9126e6f8ec6b1015113a3abac63",
	);
	await expect(reply).toContainText(
		"This sentence is visible only after the full message loads.",
	);
	const fullMessage = reply.getByRole("button", { name: "Show full message" });
	const showLess = reply.getByRole("button", { name: "Show less" });
	await expect(fullMessage).toHaveCount(0);
	await expect(showLess).toHaveCount(0);
	if (!serverPushBus) throw new Error("ServerPush bus is not initialized.");
	serverPushBus.publish(
		serverPushSchema.parse({
			kind: "model_activity",
			session_id: SESSION_ID,
			server_message_id: "model_activity_pending_shell",
			sent_at: new Date().toISOString(),
			model_call_id: "model_call_pending",
			tool_call_id: "tool_call_pending_shell",
			tool_id: "tool:shell.exec",
			status: "preparing",
		}),
	);
	await expect(page.locator(`${AI_NODE_PAGE}`)).toContainText(
		"Last tool selected: shell exec",
	);
	await page.locator(".conversation-working").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "live-tool-calling.png"),
	});
	fixtureState.pendingModelCallId = "model_call_pending_tool_followup_1";
	serverPushBus.publish(
		serverPushSchema.parse({
			kind: "target_updated",
			session_id: SESSION_ID,
			server_message_id:
				"model_call_update:model_call_pending_tool_followup_1:model.model_call.started",
			sent_at: new Date().toISOString(),
			latest_event_seq: 9,
			affected_targets: [
				{
					kind: "conversation",
					session_id: SESSION_ID,
					conversation_id: AGENT_CONVERSATION_ID,
				},
			],
			read_model_hints: [
				{
					kind: "conversation_page",
					session_id: SESSION_ID,
					conversation_id: AGENT_CONVERSATION_ID,
				},
			],
		}),
	);
	await expect(page.locator(".conversation-working")).toContainText("Working…");
	await expect(page.locator(".conversation-working")).not.toContainText(
		"Last tool selected: shell exec",
	);
	await page.evaluate(() => window.dispatchEvent(new Event("nimblings:freeze")));
	const uncachedTool = page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Introspection query" });
	const uncachedExpand = uncachedTool.getByRole("button", {
		name: "Expand Introspection query",
	});
	await expect(uncachedExpand).toBeVisible();
	await expect(uncachedTool.locator(".tool-toggle svg")).toHaveCount(1);
	const toolGeometry = await uncachedTool.evaluate((row) => ({
		rowHeight: row.getBoundingClientRect().height,
		buttonHeight:
			row.querySelector("button")?.getBoundingClientRect().height ?? 0,
	}));
	expect(toolGeometry.buttonHeight).toBeGreaterThan(0);
	await expectElementCenterUncovered(uncachedExpand);
	expect(toolGeometry.rowHeight).toBeGreaterThanOrEqual(
		toolGeometry.buttonHeight,
	);
	await uncachedExpand.click();
	await expect(uncachedTool).toContainText(
		"Details are unavailable while offline.",
	);
	await expect(uncachedTool).not.toContainText("Loading details…");
	await uncachedTool
		.getByRole("button", { name: "Collapse Introspection query" })
		.click();
	await page.evaluate(() => window.dispatchEvent(new Event("nimblings:resume")));
	await expect(reply).toContainText(
		"This sentence is visible only after the full message loads.",
	);
	await reply.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "message-complete.png"),
	});
	await expect(page.locator(`${AI_NODE_PAGE}`)).toContainText(
		"Which presentation theme should I use?",
	);
	await expect(page.locator(".conversation-input-form")).toContainText(
		"Input needed",
	);
	await expect(page.locator(`${AI_NODE_PAGE}`)).toContainText(
		"Working…",
	);
	await expect(page.locator(`${AI_NODE_PAGE}`)).not.toContainText(
		"Model call",
	);
	await expect(page.locator(`${AI_NODE_PAGE}`)).not.toContainText(
		"Policy",
	);
	await expect(page.locator(`${AI_NODE_PAGE}`)).not.toContainText(
		"fixture-provider",
	);
	const initialTabCount = await page.locator(".tab").count();
	const conversationInput = page.locator(".conversation-input-form");
	await conversationInput
		.getByPlaceholder("Your answer")
		.fill("A quiet midnight theme");
	await conversationInput
		.getByRole("button", { name: "Answer", exact: true })
		.click();
	await waitForCommand("input_request.answer");
	await expect(page.locator(`${AI_NODE_PAGE}`)).toBeVisible();
	expect(await page.locator(".tab").count()).toBe(initialTabCount);

	const cases = [
		{
			button: "Expand Write file",
			kind: "write",
			viewerCount: 1,
			additions: 2,
			dropdownDeletions: 0,
			verifyFullDetail: false,
			facts: [
				"src/generated.ts",
				"Action",
				"Write",
				"Bytes written",
				"41",
				"export const answer = 42;",
			],
			screenshot: "file-change-write.png",
		},
		{
			button: "Expand Update file",
			kind: "update",
			viewerCount: 1,
			additions: 1,
			dropdownDeletions: 1,
			verifyFullDetail: true,
			facts: [
				"src/generated.ts",
				"Action",
				"Update",
				"Replacements",
				"2",
				"export const answer = 43;",
			],
			screenshot: "file-change-update.png",
		},
	] as const;
	const connectedToolRows = page.locator(".transcript-tool-row");
	const connectedBoxes = await connectedToolRows.evaluateAll((rows) =>
		rows.slice(0, 4).map((row) => {
			const box = row.getBoundingClientRect();
			return {
				top: box.top,
				bottom: box.bottom,
				left: box.left,
				right: box.right,
			};
		}),
	);
	for (let index = 1; index < connectedBoxes.length; index += 1) {
		expect(
			Math.abs(connectedBoxes[index - 1].bottom - connectedBoxes[index].top),
		).toBeLessThanOrEqual(1);
		expect(connectedBoxes[index].left).toBe(connectedBoxes[0].left);
		expect(connectedBoxes[index].right).toBe(connectedBoxes[0].right);
	}

	for (const testCase of cases) {
		await page.getByRole("button", { name: testCase.button }).click();
		const detail = page.getByTestId("file-change-detail");
		await expect(detail).toHaveAttribute(
			"data-file-change-kind",
			testCase.kind,
		);
		for (const fact of testCase.facts) {
			await expect(detail).toContainText(fact);
		}
		await expect(detail.locator(".file-diff-viewer")).toHaveCount(
			testCase.viewerCount,
		);
		await expect(detail.locator(".file-diff-line.addition")).toHaveCount(
			testCase.additions,
		);
		await expect(detail.locator(".file-diff-line.deletion")).toHaveCount(
			testCase.dropdownDeletions,
		);
		await expect(detail.locator(".diff-stat-additions").first()).toContainText(
			"+",
		);
		await expect(detail.locator(".diff-stat-deletions").first()).toContainText(
			"-",
		);
		for (const forbidden of ["changed_ranges_json", "files_json"]) {
			await expect(page.locator(`${AI_NODE_PAGE}`)).not.toContainText(
				forbidden,
			);
		}
		expect(await page.locator(".tab").count()).toBe(initialTabCount);
		await expect(page.locator(".operation-detail-page")).toHaveCount(0);
		await waitForStablePaint(page);
		await page.screenshot({
			path: join(EVIDENCE_DIR, "screenshots", testCase.screenshot),
		});
		const detailed = page
			.locator(".transcript-tool-row")
			.filter({ has: detail })
			.getByRole("button", { name: "Open detail", exact: true });
		await expect(detailed).toHaveCount(1);
		if (testCase.verifyFullDetail) {
			await detailed.click();
			const detailedPage = page.locator(".operation-detail-page");
			await expect(detailedPage).toBeVisible();
			for (const fact of ["Update", "src/generated.ts"]) {
				await expect(detailedPage).toContainText(fact);
			}
			await expect(detailedPage.locator(".file-diff-viewer")).toHaveCount(1);
			await expect(
				detailedPage.locator(".file-diff-line.deletion"),
			).toHaveCount(1);
			await expect(
				detailedPage.getByRole("heading", { name: "Result", exact: true }),
			).toHaveCount(0);
			// Metadata, where a file change has any, stays closed by default.
			await expect(detailedPage.locator(".technical-metadata[open]")).toHaveCount(0);
			await waitForStablePaint(page);
			await detailedPage.screenshot({
				path: join(EVIDENCE_DIR, "screenshots", "file-change-detailed-tab.png"),
			});
			expect(await page.locator(".tab").count()).toBe(initialTabCount + 1);
			await page.locator(AI_NODE_TAB).getByRole("tab").click();
		}
		if (testCase.verifyFullDetail) {
			await expect(
				page.getByRole("button", { name: testCase.button }),
			).toBeVisible();
		} else {
			await page
				.getByRole("button", {
					name: `Collapse ${testCase.button.replace("Expand ", "")}`,
				})
				.click();
		}
	}

	const introspection = page.getByRole("button", {
		name: "Expand Introspection query",
	});
	const introspectionRow = page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Introspection query" });
	await expect(introspectionRow.locator(".tool-primary")).toHaveText(
		"Tool invocations · selected FlowRun",
	);
	await introspection.click();
	for (const fact of [
		"Data set",
		"Tool invocations",
		"Scope",
		"Selected FlowRun",
		"Result",
		"3 results",
		"Limit",
		"10",
		"Content",
		"preview",
		"Dropdown preview bounded",
		"18 records omitted",
		"19 lines omitted",
		"499 characters omitted",
		"tool result truncated",
	]) {
		await expect(introspectionRow).toContainText(fact);
	}
	await expect(introspectionRow).not.toContainText("flow_run_secret_identity");
	await expect(introspectionRow).not.toContainText("operation_file_update_a");
	const tabsBeforeIntrospectionDetail = await page.locator(".tab").count();
	await introspectionRow
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	await expect(page.locator(".operation-detail-page")).toBeVisible();
	await expect
		.poll(() =>
			page.locator(".content-surface").evaluate((element) => element.scrollTop),
		)
		.toBe(0);
	await expect(page.locator(".operation-detail-header")).toBeInViewport();
	await expect(page.getByTestId("introspection-record")).toHaveCount(3);
	for (const fact of [
		"operation_file_update_a",
		"src/a.ts",
		"operation_file_update_b",
		"src/b.ts",
		"operation_file_update_c",
		"replacement_not_found",
		"The requested text was not found.",
	]) {
		await expect(page.locator(".introspection-operation-detail")).toContainText(
			fact,
		);
	}
	await expect(page.locator(".technical-metadata[open]")).toHaveCount(0);
	expect(await page.locator(".tab").count()).toBe(
		tabsBeforeIntrospectionDetail + 1,
	);
	await page.locator(AI_NODE_TAB).getByRole("tab").click();
	await page
		.getByRole("button", { name: "Expand Introspection query" })
		.click();
	await introspectionRow
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	expect(await page.locator(".tab").count()).toBe(
		tabsBeforeIntrospectionDetail + 1,
	);
	await waitForStablePaint(page);
	await page.locator(".operation-detail-page").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "introspection-detailed-tab.png"),
	});

	await page.locator(AI_NODE_TAB).getByRole("tab").click();
	const searchRow = page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Search Grep" });
	await searchRow.getByRole("button", { name: "Expand Search Grep" }).click();
	for (const fact of [
		"ctx.inputs",
		"src/flow/node-runtimes.ts:152:18",
		"const inputs = ctx.inputs;",
		"src/typescriptExecution/service.ts:87:11",
		"return ctx.inputs;",
	]) {
		await expect(searchRow).toContainText(fact);
	}
	await expect(searchRow).not.toContainText("Working directory");
	await searchRow.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "search-grep-dropdown.png"),
	});
	await searchRow
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	const searchDetail = page.locator(".operation-detail-page");
	await searchDetail.getByText("Search scope", { exact: true }).click();
	for (const fact of [
		"literal text",
		"Case",
		"Sensitive",
		"Working directory",
		"Include",
		"**/*.{ts,tsx}",
		"Exclude",
		"dist/**",
		"ripgrep defaults",
	]) {
		await expect(searchDetail).toContainText(fact);
	}
	await expect(searchDetail).toContainText("3 matches in 2 files");
	await expect(searchDetail).toContainText("src/typescriptExecution/service.ts");
	await waitForStablePaint(page);
	await searchDetail.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "search-grep-detailed-tab.png"),
	});

	await page.locator(AI_NODE_TAB).getByRole("tab").click();
	const failureToggle = page.getByRole("button", {
		name: "Expand Fixture Validate Graph",
	});
	await expect(failureToggle).toHaveCount(1);
	const failureRow = page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Typed workflow" });
	await expect(failureRow).toHaveCount(1);
	await expect(
		failureRow.getByText(GENERIC_FAILURE_MESSAGE, { exact: true }),
	).toHaveCount(0);
	await failureToggle.click();
	await expect(
		failureRow.getByText(GENERIC_FAILURE_MESSAGE, { exact: true }),
	).toHaveCount(1);
	await expect(failureRow.locator('[role="alert"]')).toHaveText(
		GENERIC_FAILURE_MESSAGE,
	);
	await expect(failureRow).toContainText("graph_input_failed");
	await expect(failureRow).toContainText("GRAPH_COMPILE_INVALID");
	await expect(failureRow).toContainText("$.nodes[2].config.code");
	await expect(failureRow).not.toContainText("Dropdown preview bounded");
	await failureRow
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	const failureDetail = page.locator(".operation-detail-page");
	await expect(
		failureDetail.getByText(GENERIC_FAILURE_MESSAGE, { exact: true }),
	).toHaveCount(1);
	await expect(failureDetail.locator('[role="alert"]')).toContainText(
		GENERIC_FAILURE_MESSAGE,
	);
	await failureDetail
		.getByRole("region", { name: "Tool JSON result" })
		.getByRole("button", { name: "Expand all" })
		.click();
	await expect(failureDetail).toContainText("GRAPH_COMPILE_INVALID");
	await expect(failureDetail).toContainText("$.nodes[2].config.code");
	await expect(failureDetail).toContainText("graph_input_failed");
	await page.reload();
	await openAINodeHarness(page);
	const reloadedFailureRow = page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Typed workflow" });
	await reloadedFailureRow
		.getByRole("button", { name: "Expand Fixture Validate Graph" })
		.click();
	await reloadedFailureRow
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	await expect(
		page
			.locator(".operation-detail-page")
			.getByText(GENERIC_FAILURE_MESSAGE, { exact: true }),
	).toHaveCount(1);
	await expect(
		page.locator(".operation-detail-page").locator('[role="alert"]'),
	).toContainText(GENERIC_FAILURE_MESSAGE);
});

test("shows the current Thinking summary, holds it briefly when the model moves on, and replaces it with the next one", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.showAiConversationRuntime = true;
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	const pushBus = serverPushBus;
	if (!pushBus) throw new Error("ServerPush bus is not initialized.");
	const now = Date.now();
	const streamId = modelTextStreamId("model_call_pending");
	const reasoning = (id: string, text: string, sequence: number, at: number) => pushBus.publish(serverPushSchema.parse({
		kind: "content_delta", content_kind: "model_reasoning", session_id: SESSION_ID,
		server_message_id: id, sent_at: new Date(now + at).toISOString(), stream_id: streamId,
		message_id: id, text_delta: text, sequence,
	}));
	reasoning("thinking_first", "Checking the report", 1, 100);
	const activity = page.locator(`${AI_NODE_PAGE} [data-testid='turn-activity']`);
	await expect(activity).toHaveAttribute("data-thinking", "true");
	await expect(activity).toContainText("Thinking");
	await expect(activity.getByTestId("thinking-summary")).toHaveText("Checking the report");
	expect(await activity.evaluate(element => {
		const label = element.querySelector(".turn-activity-text > span:first-child")!.getBoundingClientRect();
		const summary = element.querySelector(".turn-activity-summary")!.getBoundingClientRect();
		return Math.abs(summary.top - label.top) < 5 && summary.left >= label.right;
	})).toBe(true);
	await expect(page.locator(".conversation-reasoning")).toHaveCount(0);
	await activity.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "thinking-current-line.png") });
	pushBus.publish(serverPushSchema.parse({
		kind: "model_activity", session_id: SESSION_ID, server_message_id: "thinking_tool_started",
		sent_at: new Date(now + 200).toISOString(), model_call_id: "model_call_pending",
		tool_call_id: "tool_call_next", tool_id: "tool:file.read", status: "preparing",
	}));
	// A short summary right before a tool call stays readable under the real phase for a while.
	await expect(activity).toHaveAttribute("data-thinking", "held");
	await expect(activity.getByTestId("thinking-summary")).toHaveText("Checking the report");
	reasoning("thinking_second", "Now checking the answer", 2, 300);
	await expect(activity).toHaveAttribute("data-thinking", "true");
	// The newer summary replaces the held one; nothing queues.
	await expect(activity.getByTestId("thinking-summary")).toHaveText("Now checking the answer");
	pushBus.publish(serverPushSchema.parse({
		kind: "content_delta", content_kind: "model_text", session_id: SESSION_ID,
		server_message_id: "thinking_body", sent_at: new Date(now + 400).toISOString(), stream_id: streamId,
		message_id: "message_after_thinking", message_phase: "commentary", text_delta: "Answer text is arriving.", sequence: 3,
	}));
	await expect(page.getByText("Answer text is arriving.")).toBeVisible();
	await expect(page.locator("[data-thinking='true']")).toHaveCount(0);
	// Reply text is visible, so the held summary leaves after about five seconds.
	await expect(page.locator("[data-thinking]")).toHaveCount(0, { timeout: testTime(9_000) });
	await expect(page.locator(".conversation-reasoning")).toHaveCount(0);
});

test("highlights only a running Graph node with a green pulsing halo that keeps moving under reduced motion", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.aiNodeStatus = "succeeded";
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	const canvas = page.locator("[data-testid='graph-canvas']");
	const running = canvas.locator('.graph-node[data-runtime-status="running"]');
	await expect(running).toHaveAttribute("data-running", "true");
	await expect(running.locator(".graph-node-running-label")).toHaveText("Running");
	await expect(canvas.locator('.graph-node[data-runtime-status="ran"][data-running="true"]')).toHaveCount(0);
	// Running is a green fill and a green line travelling round the card; the card keeps its grey edge.
	expect(await running.evaluate(node => getComputedStyle(node).backgroundColor)).toBe("rgb(231, 245, 236)");
	expect(await running.evaluate(node => getComputedStyle(node).borderTopColor)).toBe("rgb(207, 215, 226)");
	expect(await running.evaluate(node => getComputedStyle(node).outlineStyle)).toBe("none");
	const beam = running.locator(".graph-node-beam rect");
	await expect(beam).toHaveCount(1);
	// The pulse lives on a separate non-interactive halo layer.
	const halo = running.locator(".graph-running-halo");
	await expect(halo).toHaveCount(1);
	await expect(canvas.locator(".graph-running-halo")).toHaveCount(1);
	expect(await halo.evaluate(node => getComputedStyle(node).animationName)).toBe("graph-running-halo");
	// The travelling line must be clearly green, never the old yellow.
	const [red, green, blue] = (await beam.evaluate(node => getComputedStyle(node).stroke)).match(/\d+/g)!.map(Number) as [number, number, number];
	expect(green).toBeGreaterThan(red + 40);
	expect(green).toBeGreaterThan(blue + 20);
	await canvas.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "graph-running-green-1200.png") });
	// The user asked for animation that always moves: the OS reduce-motion setting is not honoured here.
	await page.emulateMedia({ reducedMotion: "reduce" });
	expect(await halo.evaluate(node => getComputedStyle(node).animationName)).toBe("graph-running-halo");
	expect(await halo.evaluate(node => getComputedStyle(node).animationPlayState)).toBe("running");
	expect(await beam.evaluate(node => getComputedStyle(node).animationName)).toBe("graph-node-beam");
	await expect(running).toHaveAttribute("data-running", "true");
	fixtureState.flowStatus = "paused";
	publishFlowTimelineUpdated();
	await expect(running).not.toHaveAttribute("data-running", "true");
	fixtureState.flowStatus = "running";
	publishFlowTimelineUpdated();
	await expect(running).toHaveAttribute("data-running", "true");
	fixtureState.flowStatus = "succeeded";
	publishFlowTimelineUpdated();
	await expect(running).not.toHaveAttribute("data-running", "true");
	await expect(running.locator(".graph-node-running-label")).toHaveCount(0);
	await expect(halo).toHaveCount(0);
});

test("keeps each Graph tab identity-bound to its selected Snapshot across FlowRun updates", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();

	const graphTab = page.locator(".tab.tab-kind-graph");
	const graphPage = page.locator(".graph-runtime-page");
	await expect(graphTab).toHaveCount(1);
	await expect(graphTab).toHaveClass(/active/);
	await expect(page.locator(".tab.tab-kind-captain")).not.toHaveClass(/active/);
	await expect(graphTab.locator('.tab-status-marker[data-status="running"]')).toHaveCount(1);
	await expect(
		graphPage.locator(".graph-runtime-strip > .state-chip").first(),
	).toHaveText("running");
	await expect(
		graphPage.getByRole("button", { name: "Run", exact: true }),
	).toBeDisabled();
	await expect(graphPage.locator(".graph-runtime-strip")).toContainText("FlowRun 1");
	// The strip no longer prints the version; the page itself stays bound to the selected Snapshot.
	await expect(graphPage).toHaveAttribute("data-graph-version-id", GRAPH_VERSION_ID);
	await expect(graphPage.locator(".graph-command-card")).toHaveCount(0);
	await expect(
		graphPage.getByText(GRAPH_PREVIEW_DIAGNOSTIC, { exact: true }),
	).toHaveCount(0);
	await expect(
		graphPage.getByText(GRAPH_PREVIEW_HASH.slice(0, 12), { exact: true }),
	).toHaveCount(0);
	await expect(
		graphPage.locator(".graph-node-title", { hasText: "Preview B plan" }),
	).toHaveCount(0);
	await expect(
		graphPage.locator(".graph-node-title", { hasText: "Preview B output" }),
	).toHaveCount(0);
	await expect(
		graphPage.locator(".graph-node-title", { hasText: "Run shell check" }),
	).toBeVisible();
	await graphPage.locator(".react-flow__node", { hasText: "Finish" }).click();
	const inspector = graphPage.locator(".graph-inspector");
	await expect(inspector).toContainText(RUNTIME_A_OUTPUT);
	await expect(
		inspector.getByRole("button", { name: "Open operation", exact: true }),
	).toHaveCount(0);
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"graph-identity-runtime-a-1200x800.png",
		),
	});
	await inspector.getByRole("button", { name: "Close inspector" }).click();

	fixtureState.flowRunCommandCreated = false;
	fixtureState.flowStatus = "succeeded";
	publishFlowTimelineUpdated();
	publishTargetUpdated();
	await expect(
		graphPage.getByRole("button", { name: "Run", exact: true }),
	).toBeEnabled();
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await expect(graphTab).toHaveCount(1);
	await expect(graphTab).toHaveClass(/active/);
	await expect(page.locator(".tab.tab-kind-captain")).not.toHaveClass(/active/);
	await expect(graphTab.locator('.tab-status-marker[data-status="running"]')).toHaveCount(0);
	await expect(
		graphPage.locator(".graph-runtime-strip > .state-chip").first(),
	).toHaveText("succeeded");
	await expect(
		graphPage.getByRole("button", { name: "Run", exact: true }),
	).toBeVisible();
	await expect(
		graphPage.getByText(GRAPH_PREVIEW_DIAGNOSTIC, { exact: true }),
	).toHaveCount(0);
	await expect(
		graphPage.getByText(GRAPH_PREVIEW_HASH.slice(0, 12), { exact: true }),
	).toHaveCount(0);
	await expect(
		graphPage.locator(".graph-node-title", { hasText: "Preview B plan" }),
	).toHaveCount(0);
	await expect(
		graphPage.locator(".graph-node-title", { hasText: "Preview B output" }),
	).toHaveCount(0);
	await expect(
		graphPage.locator(".graph-node-title", { hasText: "Run shell check" }),
	).toBeVisible();
	await expect(
		graphPage.locator(".graph-node-title", { hasText: "Finish" }),
	).toBeVisible();
	await expect(
		graphPage.getByText(RUNTIME_A_OUTPUT, { exact: true }),
	).toHaveCount(0);
	await graphPage.locator(".react-flow__node", { hasText: "Finish" }).click();
	await expect(inspector).toContainText(RUNTIME_A_OUTPUT);
	await inspector.getByRole("button", { name: "Close inspector" }).click();
	await graphPage.getByRole("button", { name: "Run", exact: true }).click();
	await expect.poll(() => fixtureState.flowRunCommandCreated).toBe(true);
	const runCommand = commandByType("graph_version.run");
	expect(runCommand.params).toEqual({
		sessionId: SESSION_ID,
		graphVersionId: GRAPH_VERSION_ID,
	});
	expect(runCommand.payload.graph_id).toBe(GRAPH_ID);
	await expect(graphTab.locator('.tab-status-marker[data-status="running"]')).toHaveCount(1);
	await expect(graphTab).toHaveClass(/active/);
	await expect(graphPage).toBeVisible();
	await expect(
		graphPage.locator(".graph-runtime-strip > .state-chip").first(),
	).toHaveText("running");
	await expect(
		graphPage.getByRole("button", { name: "Run", exact: true }),
	).toBeDisabled();

	await page.setViewportSize({ width: 1000, height: 700 });
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"graph-identity-selected-snapshot-1000x700.png",
		),
	});
});

test("shows the configured Fork Captain context mode without storage coordinates", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.contextOriginMode = "fork_captain";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	// The context mode is part of the node's definition, read in the Graph Inspector.
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await page.locator(".react-flow__node", { hasText: "Plan graph" }).click();
	const contextProvenance = page.locator(".graph-inspector .inspector-context");
	await expect(contextProvenance).toHaveText("Context: Fork Captain");
	await expect(contextProvenance).not.toContainText(CAPTAIN_CONVERSATION_ID);
	await expect(contextProvenance).not.toContainText("turn_captain");
	await expect(contextProvenance).not.toContainText(
		"content_webui_fork_captain_captain_context",
	);
});

test("keeps multiple named Graph tabs browser-local and removes a deleted selection", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.captainPromptSubmitted = true;
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);

	await expect(
		page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`),
	).toHaveText(/Replayable Java HTTP server repair/);
	await expect(
		page.locator(`[data-tree-item-id="graph:${SECOND_GRAPH_ID}"]`),
	).toHaveText(/Release readiness audit/);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await page.locator(`[data-tree-item-id="graph:${SECOND_GRAPH_ID}"]`).click();

	const graphTabs = page.locator(".tab.tab-kind-graph");
	await expect(graphTabs).toHaveCount(2);
	await expect(
		page.getByRole("tab", {
			name: new RegExp(
				`^${GRAPH_NAME}(?: · (?:working|waiting|paused|ended))?$`,
			),
		}),
	).toBeVisible();
	await expect(
		page.getByRole("tab", { name: SECOND_GRAPH_NAME, exact: true }),
	).toHaveAttribute("aria-selected", "true");
	await expect(page.locator(".graph-runtime-page")).toHaveAttribute(
		"data-graph-id",
		SECOND_GRAPH_ID,
	);
	await expect(page.locator(".graph-runtime-page h2")).toHaveText(
		SECOND_GRAPH_NAME,
	);
	await expect(page.locator(".graph-profile-advice")).toContainText(
		"Rerun: conditional",
	);
	await expect(page.locator(".graph-profile-advice")).toContainText(
		"Recovery: restart",
	);
	const productUrl = new URL(page.url());
	expect([...productUrl.searchParams.keys()]).toEqual(["session"]);

	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "multi-graph-tabs-1200x800.png"),
	});
	await page.setViewportSize({ width: 720, height: 800 });
	await expectElementCenterUncovered(
		page.getByRole("tab", { name: SECOND_GRAPH_NAME, exact: true }),
	);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "multi-graph-tabs-720x800.png"),
	});

	await page.reload();
	await expect(graphTabs).toHaveCount(2);
	await expect(
		page.getByRole("tab", { name: SECOND_GRAPH_NAME, exact: true }),
	).toHaveAttribute("aria-selected", "true");
	await expect(page.locator(".graph-runtime-page")).toHaveAttribute(
		"data-graph-id",
		SECOND_GRAPH_ID,
	);
	await expect(page.locator(".graph-runtime-page h2")).toHaveText(
		SECOND_GRAPH_NAME,
	);
	fixtureState.secondGraphDeleted = true;
	publishTargetUpdated();
	await expect(
		page.locator(`[data-tree-item-id="graph:${SECOND_GRAPH_ID}"]`),
	).toHaveCount(0);
	await expect(
		page.getByRole("tab", { name: SECOND_GRAPH_NAME, exact: true }),
	).toHaveCount(0);
	await expect(
		page.getByRole("tab", {
			name: new RegExp(
				`^${GRAPH_NAME}(?: · (?:working|waiting|paused|ended))?$`,
			),
		}),
	).toHaveAttribute("aria-selected", "true");
	await expect(page.locator(".graph-runtime-page")).toHaveAttribute(
		"data-graph-id",
		GRAPH_ID,
	);
	const storedWorkspace = await page.evaluate(
		(sessionId) =>
			sessionStorage.getItem(`nimblings.graphWorkspace:${sessionId}`),
		SESSION_ID,
	);
	expect(storedWorkspace).not.toContain(SECOND_GRAPH_ID);
});

test("navigates workspace tabs with the keyboard", async ({ page }) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openFlowRun(page);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();

	const captainTab = page.getByRole("tab", { name: "Captain agent" });
	const flowRunTab = page.locator(".tab-kind-flowrun").getByRole("tab");
	const graphTab = page.getByRole("tab", {
		name: new RegExp(`^${GRAPH_NAME}(?: · (?:working|waiting|paused|ended))?$`),
	});
	await expect(graphTab).toHaveAttribute("aria-selected", "true");
	await expect(graphTab).toHaveAttribute("tabindex", "0");
	await expect(captainTab).toHaveAttribute("tabindex", "-1");

	await graphTab.press("Home");
	await expect(captainTab).toBeFocused();
	await expect(captainTab).toHaveAttribute("aria-selected", "true");
	await captainTab.press("ArrowRight");
	await expect(flowRunTab).toBeFocused();
	await flowRunTab.press("End");
	await expect(graphTab).toBeFocused();
	await graphTab.press("ArrowRight");
	await expect(captainTab).toBeFocused();

	await expect(captainTab).toHaveAttribute(
		"aria-controls",
		"nimblings-tabpanel-captain",
	);
	await expect(page.getByRole("tabpanel")).toHaveAttribute(
		"id",
		"nimblings-tabpanel-captain",
	);
	await expect(page.getByRole("tabpanel")).toHaveAttribute(
		"aria-labelledby",
		"nimblings-tab-captain",
	);
});

test("closes the active tab to browser-local MRU before Captain fallback", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	await openFlowRun(page);
	await page
		.getByRole("tab", {
			name: new RegExp(
				`^${GRAPH_NAME}(?: · (?:working|waiting|paused|ended))?$`,
			),
		})
		.click();

	await page
		.getByRole("button", { name: `Close ${GRAPH_NAME}`, exact: true })
		.click();
	await expect(
		page.locator(".tab-kind-flowrun").getByRole("tab"),
	).toHaveAttribute("aria-selected", "true");
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "mru-close-selects-flowrun.png"),
	});
	await page
		.locator(".tab-kind-flowrun")
		.getByRole("button", { name: /^Close / })
		.click();
	await expect(page.getByRole("tab", { name: "Captain agent" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "mru-captain-fallback.png"),
	});
});

test("submits a captain prompt, opens Graph, and runs it through command routes", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.captainPromptSubmitted = false;
	fixtureState.previewConfirmed = false;
	fixtureState.flowRunCommandCreated = false;
	fixtureState.flowStatus = "succeeded";

	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await expect(page.getByText("Captain request accepted")).toBeVisible();
	await page
		.getByPlaceholder("Ask Captain anything, or describe a Graph you want")
		.fill("Build a replayable Java HTTP server repair graph.");
	await page.getByRole("button", { name: "Send" }).click();
	await expect(
		page.getByText(
			"I prepared a replayable Java HTTP server workflow for review.",
		),
	).toBeVisible();
	const graphCreateTool = page
		.locator('.transcript-tool-row[data-tool-outcome="success"]')
		.filter({ hasText: "Create Graph" });
	await expect(graphCreateTool).toHaveCount(1);
	await expect(graphCreateTool).toContainText("success");
	await expect(page.locator(".graph-preview-turn")).toHaveCount(0);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await page.getByRole("button", { name: "Graph details", exact: true }).click();
	await expect(
		page.getByRole("heading", { name: GRAPH_NAME }).first(),
	).toBeVisible();
	await expect(page.locator(".graph-runtime-details")).toContainText("V1");
	await expect(page.locator("[data-testid='graph-canvas']")).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "command-graph.png"),
	});
	await writeDomSnapshot(page, "command-graph.html");

	await page.getByRole("button", { name: "Run", exact: true }).click();
	await expect.poll(() => fixtureState.flowRunCommandCreated).toBe(true);
	const runCommand = commandByType("graph_version.run");
	expect(runCommand.params).toEqual({
		sessionId: SESSION_ID,
		graphVersionId: GRAPH_VERSION_ID,
	});
	expect(runCommand.payload.graph_id).toBe(GRAPH_ID);
	expect(fixtureState.previewConfirmed).toBe(false);
	await expect(page.locator(".graph-runtime-page")).toBeVisible();
	await openFlowRun(page);
	await expect(
		page.getByRole("button", { name: "Pause Session", exact: true }),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Stop FlowRun", exact: true }),
	).toBeVisible();
	fixtureState.flowStatus = "succeeded";
	publishFlowTimelineUpdated();
	await expect(page.locator(".page-header > .state-chip")).toHaveText(
		"Execution completed",
	);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "command-flowrun-succeeded.png"),
	});
	await writeDomSnapshot(page, "command-flowrun-succeeded.html");
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	await expect(page.locator("[data-testid='graph-canvas']")).toBeVisible();
	await page.locator(".react-flow__node", { hasText: "Plan graph" }).click();
	await expect(
		page.getByRole("button", { name: "Open conversation" }),
	).toBeVisible();
	await page.getByRole("button", { name: "Open conversation" }).click();
	await expect(page.locator(`${AI_NODE_TAB}.active`)).toContainText("Plan graph");
	await expectNodeRoomLeft(page);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "command-ai-node-harness.png"),
	});
	await writeDomSnapshot(page, "command-ai-node-harness.html");
});

for (const theme of ["classic", "notebook"]) test(`shows Captain queue positions and requires an explicit resume after restart (${theme})`, async ({
	page,
}) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	resetInteractionFixtureState();
	fixtureState.captainQueueNeedsRecovery = true;
	fixtureState.flowStatus = "succeeded";

	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const runningPrompt = page.locator(
		'.conversation-turn[data-item-id="message_captain_queue_1"]',
	);
	await expect(runningPrompt).toContainText("First queued prompt");
	await expect(runningPrompt.locator(".state-chip")).toHaveCount(0);
	// Scoped to the conversation: the Session tree's Processes group shows its own "Running" for a background command.
	await expect(page.locator(".main-panel").getByText("Running", { exact: true })).toHaveCount(0);
	const queue = page.getByRole("region", { name: "Queued inputs" });
	await expect(queue.getByText("Second queued prompt")).toBeVisible();
	await expect(queue.getByText("Third queued prompt")).toBeVisible();
	await expect(queue.locator(".captain-queue-position")).toHaveText(["1", "2"]);
	await expect(
		page.getByText("Turn interrupted", { exact: true }),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();

	await page.getByRole("button", { name: "Resume" }).click();
	await expect.poll(() => fixtureState.captainQueueResumed).toBe(true);
	expect(commandByType("captain_turn.resume").params.turnId).toBe("turn_captain_recovery_interrupted");
	await expect(page.getByText("Turn interrupted", { exact: true })).toHaveCount(
		0,
	);
	await expect(
		page.getByPlaceholder("Ask Captain anything, or describe a Graph you want"),
	).toBeEnabled();
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

test("runs Session Pause/Continue directly and stops Captain with the Interrupt beside Send", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.flowStatus = "succeeded";
	fixtureState.captainTurnStatus = "running";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "captain-pause-stop-controls.png"),
	});

	await page
		.getByRole("button", { name: "Pause Session", exact: true })
		.click();
	await waitForCommand("session.pause");
	await expect(
		page.getByRole("button", { name: "Continue Session", exact: true }),
	).toBeVisible();
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "captain-continue-control.png"),
	});

	await page
		.getByRole("button", { name: "Continue Session", exact: true })
		.click();
	await waitForCommand("session.continue");
	await expect(
		page.getByRole("button", { name: "Pause Session", exact: true }),
	).toBeVisible();

	// Captain's own Stop is gone from the left; Interrupt sits beside Send and stops only this reply.
	await expect(page.locator(".captain-turn-controls")).toHaveCount(0);
	const interrupt = page.getByRole("button", { name: "Interrupt", exact: true });
	await expect(interrupt).toBeEnabled();
	await interrupt.click();
	await waitForCommand("conversation.interrupt");
	// Nothing is replying any more, so the Interrupt is gone rather than greyed out.
	await expect(interrupt).toHaveCount(0);
	expect(
		fixtureState.commandInvocations.map((command) => command.commandType),
	).toEqual(["session.pause", "session.continue", "conversation.interrupt"]);
	const sent = commandByType("conversation.interrupt");
	expect(sent.params.conversationId).toBe(CAPTAIN_CONVERSATION_ID);
	expect(sent.payload.expected_turn_id).toBe("turn_captain_control");
});

test("does not let a stale Interrupt target cancel the queued Captain successor", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.flowStatus = "succeeded";
	fixtureState.captainTurnStatus = "running";
	fixtureState.captainStopPromotesSuccessor = true;
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	await page.getByRole("button", { name: "Interrupt", exact: true }).click();
	await waitForCommand("conversation.interrupt");
	await expect(
		page.getByRole("status").filter({ hasText: "Queued" }),
	).toBeVisible();
	// The stopped reply has nothing left to interrupt: no Interrupt until the successor can be stopped.
	await expect(
		page.getByRole("button", { name: "Interrupt", exact: true }),
	).toHaveCount(0);
	const firstInterrupt = fixtureState.commandInvocations.find(
		(command) => command.commandType === "conversation.interrupt",
	);
	expect(firstInterrupt?.payload.expected_turn_id).toBe("turn_captain_control");

	fixtureState.captainTurnControllable = true;
	fixtureState.captainStopPromotesSuccessor = false;
	publishCaptainConversationUpdated();
	await expect(
		page.getByRole("button", { name: "Interrupt", exact: true }),
	).toBeEnabled();
	await page.getByRole("button", { name: "Interrupt", exact: true }).click();
	await waitForCommand("conversation.interrupt", 2);
	const interrupts = fixtureState.commandInvocations.filter(
		(command) => command.commandType === "conversation.interrupt",
	);
	expect(interrupts.map((command) => command.payload.expected_turn_id)).toEqual([
		"turn_captain_control",
		"turn_captain_control_successor",
	]);
});

test("shows an actionable message when a Captain command cannot reach the server", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	expectBrowserConsoleErrors(page, [
		"Failed to load resource: net::ERR_CONNECTION_REFUSED",
	]);
	await page.route("**/captain-turns", (route) =>
		route.abort("connectionrefused"),
	);
	await page
		.getByPlaceholder("Ask Captain anything, or describe a Graph you want")
		.fill("Check the current project.");
	await page.getByRole("button", { name: "Send" }).click();

	await expect(
		page.locator(".input-action-feedback[role=alert]"),
	).toContainText("Sending to Nimblings failed.");
	await expect(
		page.locator(".input-action-feedback[role=alert]"),
	).toContainText("1 attempt;");
});

for (const theme of ["classic", "notebook"]) test(`routes FlowRun controls and the interrupted Flow's Restart through unique commands (${theme})`, async ({
	page,
}) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	test.slow();
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openFlowRun(page);
	await waitForStablePaint(page);
	await page.locator(".flow-controls-card").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "flowrun-pause-stop-controls.png"),
	});

	let readsBefore = fixtureState.flowReads;
	await page
		.getByRole("button", { name: "Pause Session", exact: true })
		.click();
	await waitForCommand("session.pause");
	await expect(
		page.getByRole("button", { name: "Continue Session", exact: true }),
	).toBeEnabled();

	readsBefore = fixtureState.flowReads;
	await page.getByRole("button", { name: "Stop FlowRun", exact: true }).click();
	await waitForCommand("flow_run.cancel");
	await expect.poll(() => fixtureState.flowReads).toBeGreaterThan(readsBefore);

	fixtureState.flowStatus = "paused";
	await page.reload();
	await openFlowRun(page);
	await expect(
		page.getByRole("button", { name: "Pause Session", exact: true }),
	).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "Continue Session", exact: true }),
	).toBeEnabled();
	await page.locator(".flow-controls-card").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "flowrun-continue-control.png"),
	});
	readsBefore = fixtureState.flowReads;
	await page
		.getByRole("button", { name: "Continue Session", exact: true })
		.click();
	await waitForCommand("session.continue");
	await expect(
		page.getByRole("button", { name: "Pause Session", exact: true }),
	).toBeEnabled();

	fixtureState.flowStatus = "interrupted";
	await page.reload();
	await openFlowRun(page);
	const ordinaryControls = page.locator(".flow-controls-card");
	const recoveryControls = page.locator(".failed-flow-restart");
	await expect(page.locator(".page-header > .state-chip")).toHaveText(
		"interrupted",
	);
	// Stopped on purpose reads purple everywhere, not as a warning.
	await expect(page.locator(".page-header > .state-chip")).toHaveClass(
		/\bstopped\b/,
	);
	await expect(
		ordinaryControls.getByRole("button", { name: "Pause", exact: true }),
	).toHaveCount(0);
	await expect(
		ordinaryControls.getByRole("button", { name: "Continue", exact: true }),
	).toHaveCount(0);
	await expect(
		ordinaryControls.getByRole("button", { name: "Stop FlowRun", exact: true }),
	).toHaveCount(0);
	// Current server actions offer one Restart; the retired Inspect control is absent.
	await expect(recoveryControls.getByRole("button")).toHaveCount(1);
	await expect(page.getByRole("button", { name: "Inspect unavailable", exact: true })).toHaveCount(0);
	await expect(
		recoveryControls.getByRole("button", { name: "Restart", exact: true }),
	).toBeEnabled();
	await expect(
		page.locator(".session-execution-control").getByRole("button", {
			name: "Stop FlowRun",
			exact: true,
		}),
	).toHaveCount(0);
	// Stop FlowRun is the icon on the Flow row of the Session tree; an interrupted Flow is over and is not the
	// Session's current Flow, so its row carries no Stop.
	const treeFlowStop = page
		.locator(".tree-row", { has: page.locator('.tree-title[data-tree-kind="flow"]').first() })
		.getByTestId("tree-flow-stop");
	await expect(treeFlowStop).toHaveCount(0);
	expect(
		fixtureState.commandInvocations.map((command) => command.commandType),
	).toEqual(["session.pause", "flow_run.cancel", "session.continue"]);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"recovery-interrupted-1200x800.png",
		),
	});

	await recoveryControls.scrollIntoViewIfNeeded();
	readsBefore = fixtureState.flowReads;
	await recoveryControls
		.getByRole("button", { name: "Restart", exact: true })
		.click();
	await waitForCommand("flow_run.restart");
	await expect.poll(() => fixtureState.flowReads).toBeGreaterThan(readsBefore);

	const commands = fixtureState.commandInvocations;
	expect(commands.map((command) => command.commandType)).toEqual([
		"session.pause",
		"flow_run.cancel",
		"session.continue",
		"flow_run.restart",
	]);
	expectUniqueWebCommandIds(commands);
	const restart = commandByType("flow_run.restart");
	expect(restart.params).toEqual({ sessionId: SESSION_ID, flowRunId: FLOW_RUN_ID });
	// The current route names the source Flow; no retired recovery payload is sent.
	expect(restart.payload).toEqual({ requested_by: { actor_id: "actor_captain" } });
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	const graphHeader = page.locator(".graph-runtime-strip");
	await expect(
		graphHeader.locator(".state-chip").first(),
	).toHaveText("interrupted");
	// Recovery controls sit in the Graph details, collapsed by default.
	await graphHeader.getByRole("button", { name: "Graph details" }).click();
	const graphRecoveryControls = page.locator(".graph-runtime-page .failed-flow-restart");
	await expect(
		graphRecoveryControls.getByRole("button", { name: "Restart", exact: true }),
	).toBeVisible();
	await expect(
		graphRecoveryControls.getByRole("button", { name: "Resume", exact: true }),
	).toHaveCount(0);
	await expect(treeFlowStop).toHaveCount(0);
	// The compact strip keeps Run. The interrupted Flow is over and nothing else runs or holds the Session, so Run is open.
	await expect(
		graphHeader.getByRole("button", { name: "Run", exact: true }),
	).toBeEnabled();
	// Neither the page nor the tree sent a Resume or a recovery Cancel.
	expect(
		fixtureState.commandInvocations
			.map((command) => command.commandType)
			.filter((type) => type === "recovery.resume" || type === "recovery.cancel"),
	).toEqual([]);
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

test("answers one durable FlowRun InputRequest on its FlowRun page", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.showPendingInput = true;
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await expect(page.locator(".captain-flow-runs")).toHaveCount(0);
	await openFlowRun(page);
	let flowInput = page.locator(".flow-run-state-page .inline-command-form", {
		hasText: "Approve the deployment target before continuing.",
	});
	await expect(flowInput).toHaveCount(1);
	await flowInput.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "input-pending-flow.png"),
	});
	await flowInput.getByPlaceholder("Approval answer").fill("Captain approved");
	await flowInput.getByRole("button", { name: "Answer", exact: true }).click();
	await waitForCommand("input_request.answer");
	await expect(flowInput).toHaveCount(0);

	await page.reload();
	await openFlowRun(page);
	flowInput = page.locator(".flow-run-state-page .inline-command-form", {
		hasText: "Approve the deployment target before continuing.",
	});
	await expect(flowInput).toHaveCount(0);
	const answeredHistory = page.locator("details.flow-answered-history");
	await expect(answeredHistory.locator("summary")).toHaveText(
		"Answered questions (1)",
	);
	await answeredHistory.locator("summary").click();
	await expect(
		answeredHistory.locator(".flow-questions .flow-answer"),
	).toHaveText("Captain approved");
	await answeredHistory.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "input-answered-flow.png"),
	});
	expect(commandByType("input_request.answer").params).toEqual({
		sessionId: SESSION_ID,
		inputRequestId: INPUT_REQUEST_ID,
	});
});

test("answers an AINode questionnaire with an option or with Other", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.showAiConversationRuntime = true;
	fixtureState.aiInputQuestionnaire = true;
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	const card = page.locator(".questionnaire-form");
	await expect(card).toContainText("Which presentation theme should I use?");
	await expect(card).toContainText("Dark slides with bright accents.");
	await expect(card.getByRole("radio")).toHaveCount(3);
	const answer = card.getByRole("button", { name: "Answer", exact: true });
	await expect(answer).toBeDisabled();
	// Other needs the person's own words before the questionnaire can be sent.
	await card.getByRole("radio", { name: "Other" }).check();
	await expect(answer).toBeDisabled();
	await card.getByRole("textbox", { name: "Theme: your answer" }).fill("A quiet midnight theme");
	await expect(answer).toBeEnabled();
	await card.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "questionnaire-other.png") });
	await answer.click();
	await waitForCommand("input_request.answer");
	expect(commandByType("input_request.answer").payload.answer).toEqual({
		answers: { theme: { answers: ["A quiet midnight theme"] } },
	});
});

test("routes durable AINode guidance and makes every terminal state read-only", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	// In the node's room the node composer sends the node's own message command (Guide while it works).
	const room = page.locator(`${AI_NODE_PAGE} .conversation-room-notice`);
	await expect(room).toContainText("In Plan graph · Working");
	let composer = page.locator(`${AI_NODE_PAGE} .ordered-conversation-composer`);

	const runningGuidance = "Inspect the current response before editing";
	await composer.getByRole("textbox").fill(runningGuidance);
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	await expect(
		page.getByRole("region", { name: "Queued inputs" }),
	).toContainText(runningGuidance);
	await waitForCommand("ai_node.message", 1);
	await expect(
		composer.getByRole("button", { name: "Pause", exact: true }),
	).toHaveCount(0);
	await page
		.getByRole("button", { name: "Pause Session", exact: true })
		.click();
	await waitForCommand("session.pause");

	fixtureState.aiNodeStatus = "waiting_agent";
	await page.reload();
	await openAINodeHarness(page);
	composer = page.locator(`${AI_NODE_PAGE} .ordered-conversation-composer`);
	const waitingAgentGuidance = "Preserve the child result when it arrives";
	await expect(
		composer.getByPlaceholder("Guide Plan graph · it reads this before its next step"),
	).toBeVisible();
	await composer.getByRole("textbox").fill(waitingAgentGuidance);
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	await expect(
		page.getByRole("region", { name: "Queued inputs" }),
	).toContainText(waitingAgentGuidance);
	await page
		.getByRole("button", { name: "Continue Session", exact: true })
		.click();
	await waitForCommand("session.continue", 1);
	await waitForCommand("ai_node.message", 2);

	await page
		.getByRole("button", { name: "Pause Session", exact: true })
		.click();
	await waitForCommand("session.pause", 2);
	fixtureState.aiNodeStatus = "paused";
	await page.reload();
	await openAINodeHarness(page);
	composer = page.locator(`${AI_NODE_PAGE} .ordered-conversation-composer`);
	const pausedGuidance = "Check the saved checkpoint before resuming";
	await composer.getByRole("textbox").fill(pausedGuidance);
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	await expect(
		page.getByRole("region", { name: "Queued inputs" }),
	).toContainText(pausedGuidance);
	const pausedContinue = page.getByRole("button", {
		name: "Continue Session",
		exact: true,
	});
	await expect(pausedContinue).toBeEnabled();
	await pausedContinue.click();
	await waitForCommand("session.continue", 2);
	await waitForCommand("ai_node.message", 3);

	fixtureState.aiNodeStatus = "waiting_interaction";
	await page.reload();
	await openAINodeHarness(page);
	composer = page.locator(`${AI_NODE_PAGE} .ordered-conversation-composer`);
	// A node waiting for guidance takes the message as its reply.
	await expect(room).toContainText("In Plan graph · Waiting for your reply");
	await expect(
		composer.getByPlaceholder("Reply to Plan graph"),
	).toBeVisible();
	await expect(
		composer.getByRole("button", { name: "Continue", exact: true }),
	).toHaveCount(0);
	await page.locator(".tree-row", { has: page.locator('.tree-title[data-tree-kind="flow"]').first() })
		.getByTestId("tree-flow-stop")
		.click();
	await waitForCommand("flow_run.cancel");

	fixtureState.flowStatus = "running";
	for (const terminalStatus of ["succeeded", "failed", "cancelled", "interrupted"] as const) {
		fixtureState.aiNodeStatus = terminalStatus;
		await page.reload();
		await openAINodeHarness(page);
		await expectNodeRoomLeft(page);
		await waitForStablePaint(page);
		await page.locator(AI_NODE_PAGE).screenshot({
			path: join(
				EVIDENCE_DIR,
				"screenshots",
				`ai-node-terminal-${terminalStatus}-notice.png`,
			),
		});
		if (terminalStatus === "failed") {
			await page.locator(".main-panel").screenshot({
				path: join(
					EVIDENCE_DIR,
					"screenshots",
					"ai-node-terminal-failed-read-only-1200x800.png",
				),
			});
			await writeDomSnapshot(page, "ai-node-terminal-failed-read-only.html");
		}
	}

	fixtureState.aiNodeStatus = "running";
	fixtureState.flowStatus = "succeeded";
	fixtureState.showDetailRouting = true;
	await page.reload();
	await openFlowRun(page);
	await (await openStep(page, "Plan graph"))
		.getByRole("button", { name: OPEN_CONVERSATION })
		.click();
	await expectNodeRoomLeft(page);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"ai-node-terminal-flow-read-only-1200x800.png",
		),
	});
	await writeDomSnapshot(page, "ai-node-terminal-flow-read-only.html");

	fixtureState.flowStatus = "running";
	// A closed Conversation takes no messages at all.
	fixtureState.aiNodeConversationMode = "closed";
	const closedRead = page.waitForResponse((response) => response.url().includes(`/conversations/${AGENT_CONVERSATION_ID}?`));
	await page.reload();
	await openAINodeHarness(page);
	await closedRead;
	await expect(page.locator(".top-bar .conversation-header .state-chip").first()).toHaveText("Closed");
	await expect(page.locator(`${AI_NODE_PAGE} textarea`)).toHaveCount(0);
	// Without an owning Conversation the node falls back to its read-only AINode page.
	fixtureState.aiNodeConversationMode = "missing";
	await page.reload();
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	await page.locator(".react-flow__node", { hasText: "Plan graph" }).click();
	await page.getByRole("button", { name: "Open conversation" }).click();
	await expectAINodeReadOnly(page, "AINode controls unavailable", "warning");
	await expect(
		page.getByText("No owning conversation is available yet.", { exact: true }),
	).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"ai-node-missing-conversation-read-only-1200x800.png",
		),
	});
	await writeDomSnapshot(page, "ai-node-missing-conversation-read-only.html");

	const commands = fixtureState.commandInvocations;
	expect(commands.map((command) => command.commandType)).toEqual([
		"ai_node.message",
		"session.pause",
		"session.continue",
		"ai_node.message",
		"session.pause",
		"session.continue",
		"ai_node.message",
		"flow_run.cancel",
	]);
	expectUniqueWebCommandIds(commands);
	const messages = commands.filter(
		(command) => command.commandType === "ai_node.message",
	);
	expect(
		messages.map((command) => orderedCommandText(command.payload)),
	).toEqual([runningGuidance, waitingAgentGuidance, pausedGuidance]);
	for (const message of messages) {
		expect(message.payload).not.toHaveProperty("mode");
		expect(message.payload).not.toHaveProperty("expected_active_turn_id");
	}
	const stop = commandByType("flow_run.cancel");
	expect(stop.params).toEqual({
		sessionId: SESSION_ID,
		flowRunId: FLOW_RUN_ID,
	});
	const sessionCommands = commands.filter((command) =>
		command.commandType.startsWith("session."),
	);
	expect(
		sessionCommands.map((command) => command.payload.expected_control_sequence),
	).toEqual([0, 1, 2, 3]);
	expect(
		sessionCommands.every(
			(command) =>
				command.payload.requested_by &&
				!Object.hasOwn(command.payload, "node_run_id"),
		),
	).toBe(true);
});

for (const theme of ["classic", "notebook"]) test(`keeps critical interaction surfaces unobstructed at desktop and compact viewports (${theme})`, async ({
	page,
}) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	resetInteractionFixtureState();
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	await expectElementCenterUncovered(page.locator(".top-bar"));
	await expectElementCenterUncovered(
		page.locator(".top-bar .conversation-header"),
	);
	await expectElementCenterUncovered(page.locator(`${AI_NODE_PAGE} .ordered-conversation-composer`));
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "interaction-desktop-ai-node.png"),
	});

	await page.setViewportSize({ width: 720, height: 800 });
	await expectElementCenterUncovered(page.locator(".tab.active"));
	await expectElementCenterUncovered(
		page.locator(".top-bar .conversation-header"),
	);
	await expectElementCenterUncovered(page.locator(`${AI_NODE_PAGE} .ordered-conversation-composer`));
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "interaction-compact-ai-node.png"),
	});

	fixtureState.showPendingInput = true;
	fixtureState.flowStatus = "interrupted";
	await page.reload();
	await openFlowRun(page);
	const flowControls = page.locator(".flow-controls-card");
	await expect(page.locator(".page-header > .state-chip")).toHaveText(
		"interrupted",
	);
	await expect(
		flowControls.getByRole("button", { name: "Pause", exact: true }),
	).toHaveCount(0);
	await expect(
		flowControls.getByRole("button", { name: "Continue", exact: true }),
	).toHaveCount(0);
	await expect(
		flowControls.getByRole("button", { name: "Stop FlowRun", exact: true }),
	).toHaveCount(0);
	await flowControls.scrollIntoViewIfNeeded();
	await expectElementCenterUncovered(page.locator(".page-header"));
	await expectElementCenterUncovered(flowControls);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"interaction-compact-flowrun-top.png",
		),
	});
	// Both views address the same InputRequest; the Flow owns one answer form.
	await expect(
		page.locator(".flow-questions .inline-command-form"),
	).toHaveCount(1);
	const recoveryControls = page.locator(".failed-flow-restart");
	await expect(recoveryControls.getByRole("button")).toHaveCount(1);
	const restart = recoveryControls.getByRole("button", { name: "Restart", exact: true });
	await expect(restart).toBeEnabled();
	await expect(page.getByRole("button", { name: "Inspect unavailable", exact: true })).toHaveCount(0);
	for (const width of [1200, 720]) {
		await page.setViewportSize({ width, height: 800 });
		await recoveryControls.scrollIntoViewIfNeeded();
		await expectElementCenterUncovered(recoveryControls);
		await expectElementCenterUncovered(restart);
	}
	await waitForStablePaint(page);
	await page.locator(".content-surface").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"interaction-compact-flow-controls.png",
		),
	});

	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	const graphCanvas = page.locator("[data-testid='graph-canvas']");
	await graphCanvas.scrollIntoViewIfNeeded();
	// Opening the same Graph restores the desktop viewport. Fit it to the compact canvas.
	await graphCanvas.getByRole("button", { name: "Fit all", exact: true }).click();
	const node = graphCanvas.locator(".react-flow__node", { hasText: "Plan graph" });
	await node.click({ trial: true });
	await expectElementCenterUncovered(node);
	await node.click();
	const inspector = page.locator(".graph-inspector");
	await expectElementCenterUncovered(inspector);
	const [flowBox, inspectorBox] = await Promise.all([
		page.locator(".react-flow").boundingBox(),
		inspector.boundingBox(),
	]);
	expect(flowBox).not.toBeNull();
	expect(inspectorBox).not.toBeNull();
	expect((flowBox?.y ?? 0) + (flowBox?.height ?? 0)).toBeLessThanOrEqual(
		(inspectorBox?.y ?? 0) + 1,
	);
	await expect(
		page
			.locator(".graph-inspector")
			.getByRole("button", { name: "Open conversation" }),
	).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"interaction-compact-graph-inspector.png",
		),
	});
	await writeDomSnapshot(page, "interaction-compact-graph-inspector.html");
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

test("keeps presentation-only graph positions and viewport across tab switches", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.evaluate(
		([sessionId, graphId]) =>
			sessionStorage.setItem(
				`nimblings.graphView:${sessionId}:${graphId}`,
				JSON.stringify({
					positions: { plan_graph: { x: "invalid", y: 10 } },
					viewport: { x: 0, y: 0, zoom: 0 },
				}),
			),
		[SESSION_ID, GRAPH_ID],
	);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();

	const graphCanvas = page.locator("[data-testid='graph-canvas']");
	const node = graphCanvas.locator(".react-flow__node", {
		hasText: "Plan graph",
	});
	await expect(node).toBeVisible();
	await graphCanvas.getByRole("button", { name: "Zoom in", exact: true }).click();
	const viewportTransform = await graphCanvas
		.locator(".react-flow__viewport")
		.getAttribute("style");
	const nodeTransform = () =>
		node.evaluate((element) => element.style.transform);
	const before = await nodeTransform();
	const edgePaths = () =>
		graphCanvas
			.locator(".react-flow__edge-path")
			.evaluateAll((paths) => paths.map((path) => path.getAttribute("d")));
	const beforeEdgePaths = await edgePaths();
	const box = await node.boundingBox();
	if (!box) throw new Error("Graph node has no bounding box");
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(
		box.x + box.width / 2 + 90,
		box.y + box.height / 2 + 45,
		{
			steps: 5,
		},
	);
	await page.mouse.up();
	const dragged = await nodeTransform();
	expect(dragged).not.toBe(before);
	const afterEdgePaths = await edgePaths();
	expect(
		beforeEdgePaths.filter((path, index) => path !== afterEdgePaths[index]),
	).toHaveLength(2);
	expect(afterEdgePaths.every((path) => path?.includes("C"))).toBe(true);
	expect(afterEdgePaths.join(" ")).not.toMatch(/NaN|Infinity/);

	await page.locator(".tab.tab-kind-captain").click();
	await page.locator(".tab.tab-kind-graph").click();
	await expect(graphCanvas).toBeVisible();
	await expect
		.poll(() =>
			graphCanvas.locator(".react-flow__viewport").getAttribute("style"),
		)
		.toBe(viewportTransform);
	await expect.poll(() => nodeTransform()).toBe(dragged);
	await graphCanvas.getByRole("button", { name: "More", exact: true }).click();
	await expect(
		graphCanvas.getByRole("menuitem", { name: "Reset layout" }),
	).toBeVisible();
});

test("clears every Graph focus on a true pane click without resetting presentation state", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();

	const graphCanvas = page.locator("[data-testid='graph-canvas']");
	const pane = graphCanvas.locator(".react-flow__pane");
	const planNode = graphCanvas.locator(".react-flow__node", {
		hasText: "Plan graph",
	});
	await expect(planNode).toBeVisible();
	const storageKey = `nimblings.graphView:${SESSION_ID}:${GRAPH_ID}`;
	const expectCleared = async () => {
		await expect(graphCanvas.locator(".graph-node.selected")).toHaveCount(0);
		await expect(graphCanvas.locator(".graph-edge.selected")).toHaveCount(0);
		await expect(graphCanvas.locator(".focus-related")).toHaveCount(0);
		await expect(graphCanvas.locator(".focus-dimmed")).toHaveCount(0);
		await expect(page.locator(".graph-inspector")).toHaveCount(0);
	};
	const blankPoint = async () =>
		pane.evaluate((element) => {
			const box = element.getBoundingClientRect();
			for (let y = box.bottom - 24; y > box.top + 24; y -= 32)
				for (let x = box.left + 24; x < box.right - 24; x += 32)
					if (document.elementFromPoint(x, y) === element) return { x, y };
			throw new Error("No uncovered Graph pane point");
		});
	const clickBlank = async () => {
		const point = await blankPoint();
		expect(
			await page.evaluate(
				({ x, y }) =>
					document
						.elementFromPoint(x, y)
						?.classList.contains("react-flow__pane"),
				point,
			),
		).toBe(true);
		await page.mouse.click(point.x, point.y);
	};

	const nodeBox = await planNode.boundingBox();
	if (!nodeBox) throw new Error("Graph node has no bounding box");
	await page.mouse.move(
		nodeBox.x + nodeBox.width / 2,
		nodeBox.y + nodeBox.height / 2,
	);
	await page.mouse.down();
	await page.mouse.move(
		nodeBox.x + nodeBox.width / 2 + 55,
		nodeBox.y + nodeBox.height / 2 + 30,
		{ steps: 5 },
	);
	await page.mouse.up();
	const draggedNodePosition = await planNode.evaluate(
		(element) => (element as HTMLElement).style.transform,
	);

	await planNode.click();
	await expect(planNode.locator(".graph-node.selected")).toBeVisible();
	await waitForStablePaint(page);
	await graphCanvas.getByRole("button", { name: "Zoom in", exact: true }).click();
	await page.waitForTimeout(250);
	await expect(planNode.locator(".graph-node.selected")).toBeVisible();
	const paneDragStart = await blankPoint();
	await page.mouse.move(paneDragStart.x, paneDragStart.y);
	await page.mouse.down();
	await page.mouse.move(paneDragStart.x - 70, paneDragStart.y - 45, {
		steps: 5,
	});
	await page.mouse.up();
	await expect(planNode.locator(".graph-node.selected")).toBeVisible();
	await expect(page.locator(".graph-inspector")).toBeVisible();
	const viewportBeforeClear = await graphCanvas
		.locator(".react-flow__viewport")
		.getAttribute("style");
	const nodePositionBeforeClear = await planNode.evaluate(
		(element) => (element as HTMLElement).style.transform,
	);
	expect(nodePositionBeforeClear).toBe(draggedNodePosition);
	await clickBlank();
	await expectCleared();
	await expect(graphCanvas.locator(".react-flow__viewport")).toHaveAttribute(
		"style",
		viewportBeforeClear ?? "",
	);
	await expect
		.poll(() =>
			planNode.evaluate((element) => (element as HTMLElement).style.transform),
		)
		.toBe(nodePositionBeforeClear);
	await expect
		.poll(() =>
			page.evaluate((key) => {
				const stored = sessionStorage.getItem(key);
				return stored ? JSON.parse(stored).selection : undefined;
			}, storageKey),
		)
		.toBeNull();
	await page.locator(".tab.tab-kind-captain").click();
	await page.locator(".tab.tab-kind-graph").click();
	await expectCleared();

	await planNode.click();
	await expect(planNode.locator(".graph-node.selected")).toBeVisible();
	await page.getByRole("button", { name: "Close inspector" }).click();
	await expectCleared();

	// Clear the pending 200ms single-click timer before it can reselect the node.
	await planNode.click();
	await clickBlank();
	await page.waitForTimeout(250);
	await expectCleared();

	await graphCanvas
		.locator(
			"[data-testid='rf__edge-edge_finish_retry'] .react-flow__edge-interaction",
		)
		.click();
	await expect(graphCanvas.locator(".graph-edge.selected")).toHaveCount(1);
	await clickBlank();
	await expectCleared();

	await planNode.locator(".graph-port.out").click();
	await expect(
		page.getByRole("heading", { name: "Output guard" }),
	).toBeVisible();
	await clickBlank();
	await expectCleared();

	await openFlowRun(page);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	const selectedShell = graphCanvas.locator(".react-flow__node", {
		hasText: "Run shell check",
	});
	await selectedShell.click();
	await expect(selectedShell.locator(".graph-node.selected")).toBeVisible();
	await clickBlank();
	await expectCleared();

	await page.reload();
	await expect(graphCanvas).toBeVisible();
	await expectCleared();
});

test("renders unified execution and loop-return colors and smooth dot-routed curves", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();

	const graphCanvas = page.locator("[data-testid='graph-canvas']");
	const edgePath = (edgeId: string) =>
		graphCanvas.locator(
			`[data-testid='rf__edge-${edgeId}'] .react-flow__edge-path`,
		);
	const ordinaryPath = edgePath("edge_start_plan");
	const namedPath = edgePath("edge_plan_shell");
	const loopPath = edgePath("edge_finish_retry");
	await expect(ordinaryPath).toBeVisible();
	await expect(namedPath).toBeVisible();
	await expect(loopPath).toBeVisible();

	const [ordinaryD, namedD, loopD] = await Promise.all([
		ordinaryPath.getAttribute("d"),
		namedPath.getAttribute("d"),
		loopPath.getAttribute("d"),
	]);
	expect(ordinaryD).toContain("C");
	expect(ordinaryD).not.toMatch(/[LQ]/);
	expect(namedD?.match(/ C /g)?.length).toBeGreaterThanOrEqual(7);
	expect(loopD?.match(/ C /g)?.length).toBeGreaterThanOrEqual(7);
	expect(`${namedD} ${loopD}`).not.toMatch(/[LQ]|NaN|Infinity/);

	const edgeColors = await graphCanvas
		.locator(".react-flow__edge-path")
		.evaluateAll((paths) => paths.map((path) => getComputedStyle(path).stroke));
	expect(new Set(edgeColors)).toEqual(
		new Set(["rgb(125, 135, 151)", "rgb(61, 116, 196)"]),
	);
	// Only a loop's return is dashed.
	await expect(ordinaryPath).toHaveCSS("stroke-dasharray", "none");
	await expect(namedPath).toHaveCSS("stroke-dasharray", "none");
	await expect(loopPath).not.toHaveCSS("stroke-dasharray", "none");

	const markerColors = await graphCanvas
		.locator(".react-flow__edge-path")
		.evaluateAll((paths) =>
			paths.map((path) => {
				const markerEnd = path.getAttribute("marker-end") ?? "";
				const markerId = markerEnd.match(/#([^)'\"]+)/)?.[1];
				const markerShape = markerId
					? document
							.getElementById(markerId)
							?.querySelector("path, polyline, polygon")
					: undefined;
				return markerShape ? getComputedStyle(markerShape).fill : "missing";
			}),
		);
	// Arrowheads take the destination's type hue; a loop's return keeps its blue.
	const typeHues = ["rgb(138, 108, 201)", "rgb(47, 151, 173)", "rgb(191, 143, 18)", "rgb(59, 125, 216)", "rgb(63, 154, 110)", "rgb(101, 119, 168)"];
	expect(markerColors.every((color) => typeHues.includes(color) || color === "rgb(61, 116, 196)")).toBe(true);
	expect(markerColors).toContain("rgb(61, 116, 196)");

	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "graph-edge-curves-desktop.png"),
	});

	await graphCanvas
		.locator(
			"[data-testid='rf__edge-edge_finish_retry'] .react-flow__edge-interaction",
		)
		.click();
	await expect(loopPath).toHaveClass(/\bselected\b/);
	await expect(loopPath).toHaveCSS("stroke", "rgb(61, 116, 196)");
	const colorsBeforeFocus = await graphCanvas
		.locator(".react-flow__edge-path")
		.evaluateAll((paths) => paths.map((path) => getComputedStyle(path).stroke));
	await graphCanvas
		.locator(".react-flow__node", { hasText: "Plan graph" })
		.click();
	await expect(
		graphCanvas.locator(".graph-edge.focus-dimmed").first(),
	).toBeVisible();
	const colorsAfterFocus = await graphCanvas
		.locator(".react-flow__edge-path")
		.evaluateAll((paths) => paths.map((path) => getComputedStyle(path).stroke));
	expect(colorsAfterFocus).toEqual(colorsBeforeFocus);

	await page.setViewportSize({ width: 720, height: 800 });
	await graphCanvas.scrollIntoViewIfNeeded();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "graph-edge-curves-compact.png"),
	});
});

test("shows Graph and FlowRun Variables in one deduplicated detail tab", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();

	const graphVariable = page.locator(
		`[data-tree-item-id="graph:${GRAPH_ID}:variable:joke_index"]`,
	);
	await expect(graphVariable.locator(".tree-variable-type")).toHaveCount(0);
	await expect(graphVariable).toHaveAttribute("title", /^joke_index · number · /);
	await expect(graphVariable.locator(".tree-item-label")).toHaveText(
		"joke_index",
	);
	await expect(page.locator(".graph-variable-card")).toHaveCount(0);
	await graphVariable.click();
	const inspectorValue = page.getByRole("region", { name: "Current variable value" });
	await expect(inspectorValue).toContainText("7");
	await expect(inspectorValue).toContainText("This run · running");
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "graph-variable-inspector-value.png"),
	});
	await graphVariable.dblclick();
	const variableTabs = page.locator(".tab.tab-kind-variable");
	await expect(variableTabs).toHaveCount(1);
	await expect(
		variableTabs.getByRole("tab", { name: "joke_index" }),
	).toHaveAttribute("aria-selected", "true");
	await graphVariable.dblclick();
	await expect(variableTabs).toHaveCount(1);

	const variablePage = page.locator(".variable-detail-page");
	await expect(variablePage.locator(".variable-header-actions .state-chip")).toHaveText("number");
	await expect(
		variablePage.getByRole("heading", { name: "joke_index" }),
	).toBeVisible();
	const currentValue = variablePage.locator(".variable-value-section");
	await expect(currentValue.locator(".variable-value-preview")).toHaveText("7");
	await expect(
		currentValue.getByRole("button", { name: "FlowRun 1", exact: true }),
	).toBeVisible();
	await expect(currentValue).toContainText("running");
	const provenance = variablePage.locator(".variable-provenance");
	await expect(provenance).not.toHaveAttribute("open");
	await provenance.locator("summary").click();
	await expect(provenance).toContainText(FLOW_RUN_ID);
	await expect(provenance).toContainText("V1");
	await provenance.locator("summary").click();
	await expect(variablePage.locator(".variable-history-row")).toHaveCount(0);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(
			EVIDENCE_DIR,
			"screenshots",
			"graph-variable-current-history.png",
		),
	});

	await openFlowRun(page);
	const flowVariable = page.locator(".flow-current-variables dl > div", {
		hasText: "joke_index",
	});
	await expect(flowVariable.locator("dt")).toHaveText("joke_index number");
	await expect(flowVariable.locator("dd")).toHaveText("7");
	await expect(page.locator(".flow-current-variables")).not.toContainText(
		"history",
	);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "flowrun-variables.png"),
	});
	await page.locator(".tab.tab-kind-variable").click();
	await expect(variableTabs).toHaveCount(1);
	await expect(currentValue.locator(".variable-value-preview")).toHaveText("7");
	await expect(variablePage.locator(".variable-history-row")).toHaveCount(0);
});

test("reads a complete JSON variable in Inspector and expands nested values", async ({ page }) => {
	const fullValue = { progress: { round: 4, retry: 3 }, files: { report: "Approval complete" } };
	const contentUrl = `/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}/variables/joke_index/content`;
	await page.route(`**${contentUrl}`, route => route.fulfill({ status: 200, contentType: "text/plain", body: JSON.stringify(fullValue) }));
	await page.route(`**/sessions/${SESSION_ID}/graphs/${GRAPH_ID}/variables/joke_index*`, async route => {
		const response = await route.fetch();
		const data = await response.json();
		const current = {
			...data.current_value,
			value_kind: "object",
			value_preview: { text: '{"progress":', truncated: true, omitted_chars: 68, max_chars: 12 },
			value_content_url: contentUrl,
		};
		await route.fulfill({ response, json: { ...data, current_value: current, flow_values: [current] } });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}:variable:joke_index"]`).click();
	const value = page.getByRole("region", { name: "Current variable value" });
	await expect(value.getByRole("region", { name: "Variable JSON value" })).toBeVisible();
	await expect(value.getByRole("button", { name: "Expand progress" })).toBeVisible();
	await expect(value.getByText("Approval complete")).toHaveCount(0);
	await value.getByRole("button", { name: "Expand all" }).click();
	await expect(value.getByText("Approval complete")).toBeVisible();
	await expect(value.getByText("retry")).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "graph-variable-json-expanded.png"),
	});
	await value.getByRole("button", { name: "Collapse all" }).click();
	await expect(value.getByText("progress")).toHaveCount(0);
	await value.getByRole("button", { name: "Expand root" }).click();
	await value.getByRole("button", { name: "Expand progress" }).click();
	await expect(value.getByText("retry")).toBeVisible();
});

test("keeps a previous Graph version's value out of the current Inspector", async ({ page }) => {
	await page.route(`**/sessions/${SESSION_ID}/graphs/${GRAPH_ID}/variables/joke_index*`, async route => {
		const response = await route.fetch();
		const data = await response.json();
		const oldValue = {
			...data.current_value,
			graph_version_id: "graph_version_previous",
			value_preview: { text: "OLD_RUN_SENTINEL", truncated: false, omitted_chars: 0, max_chars: 100 },
		};
		const selectedRun = new URL(route.request().url()).searchParams.has("flow_run_id");
		await route.fulfill({ response, json: {
			...data,
			declaration: selectedRun ? { ...data.declaration, graph_version_id: "graph_version_previous" } : data.declaration,
			current_value: oldValue, flow_values: [oldValue],
		} });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	const variable = page.locator(`[data-tree-item-id="graph:${GRAPH_ID}:variable:joke_index"]`);
	await variable.click();
	const inspector = page.getByRole("region", { name: "Current variable value" });
	await expect(inspector).toContainText("No value belongs to this Graph revision or FlowRun.");
	await expect(inspector).not.toContainText("OLD_RUN_SENTINEL");
	await variable.dblclick();
	const detail = page.locator(".variable-value-section");
	await expect(detail).toContainText("previous Graph version");
	await expect(detail.getByRole("button", { name: "Open that FlowRun’s value" })).toBeVisible();
	await expect(detail).not.toContainText("OLD_RUN_SENTINEL");
	await detail.getByRole("button", { name: "Open that FlowRun’s value" }).click();
	await expect(detail).toContainText("OLD_RUN_SENTINEL");
});

test("loads a truncated FlowRun JSON Output as an expandable tree", async ({ page }) => {
	const contentUrl = `/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}/outputs/json-report/content`;
	await page.route(`**${contentUrl}`, route => route.fulfill({
		status: 200, contentType: "text/plain",
		body: JSON.stringify({ report: { outcome: "approved", changes: ["a", "b"] } }),
	}));
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch();
		const data = await response.json();
		await route.fulfill({ response, json: {
			...data,
			presentation: { ...data.presentation, outputs: [{
				output_emission_id: "json-report", graph_node_id: "finish", label: "JSON report",
				value_kind: "json", text: '{"report":', truncated: true,
				content_url: contentUrl, artifacts: [],
			}] },
		} });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openFlowRun(page);
	const output = page.locator(".flow-output", { hasText: "JSON report" });
	await output.locator("summary").click();
	await expect(output).toContainText("Additional output is outside this preview.");
	await output.getByRole("button", { name: "Read full output" }).click();
	await expect(output.getByRole("region", { name: "JSON value" })).toBeVisible();
	await expect(output.locator("summary")).not.toContainText("Partial preview");
	await output.getByRole("button", { name: "Expand all" }).click();
	await expect(output.getByText("approved")).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "flow-output-json-tree.png"),
	});
	await output.getByRole("button", { name: "View source" }).click();
	await expect(output.locator(".source-code-viewer")).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "flow-output-json-source.png"),
	});
	await output.getByRole("button", { name: "View tree" }).click();
	await expect(output.getByRole("region", { name: "JSON value" })).toBeVisible();
});

test("loads a truncated JSON NodeResult in Graph Inspector", async ({ page }) => {
	const resultId = "json-node-result";
	const contentUrl = `/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}/node-results/${resultId}/content`;
	await page.route(`**${contentUrl}`, route => route.fulfill({
		status: 200, contentType: "text/plain",
		body: JSON.stringify({ report: { outcome: "approved", changes: ["a", "b"] } }),
	}));
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch();
		const data = await response.json();
		await route.fulfill({ response, json: {
			...data,
			nodes: data.nodes.map((node: { graph_node_id: string }) => node.graph_node_id === "plan_graph"
				? { ...node, result_node_result_id: resultId } : node),
			node_results: [...data.node_results, {
				node_result_id: resultId, node_run_id: AI_NODE_RUN_ID, graph_node_id: "plan_graph",
				attempt: 1, value_kind: "json", result_preview: {
					text: '{"report":', truncated: true, omitted_chars: 46, max_chars: 10,
				}, content_url: contentUrl, created_at: "2026-06-02T04:00:06.000Z",
			}],
		} });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	await page.locator(".react-flow__node", { hasText: "Plan graph" }).click();
	const inspector = page.locator(".graph-inspector");
	await expect(inspector.getByRole("button", { name: "Read full result" })).toBeVisible();
	await inspector.getByRole("button", { name: "Read full result" }).click();
	await expect(inspector.getByRole("region", { name: "Node result JSON" })).toBeVisible();
	await inspector.getByRole("button", { name: "Expand all" }).click();
	await expect(inspector.getByText("approved")).toBeVisible();
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "graph-node-result-json-tree.png"),
	});
});

test("loads a truncated published JSON result in Graph Inspector", async ({ page }) => {
	const contentUrl = `/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}/outputs/output_emission_runtime_a/content`;
	await page.route(`**${contentUrl}`, route => route.fulfill({
		status: 200, contentType: "text/plain",
		body: JSON.stringify({ report: { status: "published", files: ["report.md"] } }),
	}));
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch();
		const data = await response.json();
		await route.fulfill({ response, json: {
			...data,
			output_node_emissions: data.output_node_emissions.map((output: { output_emission_id: string }) => ({
				...output,
				value_kind: "json",
				output_preview: { text: '{"report":', truncated: true, omitted_chars: 45, max_chars: 10 },
				content_url: contentUrl,
			})),
		} });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	await page.locator(".react-flow__node", { hasText: "Finish" }).click();
	const inspector = page.locator(".graph-inspector");
	await expect(inspector.getByRole("button", { name: "Read full result" })).toBeVisible();
	await inspector.getByRole("button", { name: "Read full result" }).click();
	await expect(inspector.getByRole("region", { name: "Published output JSON" })).toBeVisible();
	await inspector.getByRole("button", { name: "Expand all" }).click();
	await expect(inspector.getByRole("region", { name: "Published output JSON" }).getByText("published", { exact: true })).toBeVisible();
});

test("opens an interactive Graph node by double-click and Enter", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();

	const graphTab = page.locator(".tab.tab-kind-graph");
	const plan = page.locator(".react-flow__node", {
		hasText: "Plan graph",
	});
	await plan.click();
	await expect(plan.locator(".graph-node.selected")).toBeVisible();
	await expect(page.locator(".graph-node.focus-related")).toHaveCount(2);
	await expect(page.locator(".graph-node.focus-dimmed")).toHaveCount(1);
	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "graph-operation-focus.png"),
	});
	await plan.dblclick();
	await expect(page.locator(AI_NODE_TAB).getByRole("tab")).toHaveAttribute("aria-selected", "true");
	await expect(graphTab.getByRole("tab")).toHaveAttribute("aria-selected", "false");
	await expect(page.locator(AI_NODE_PAGE)).toBeVisible();

	await expect(page.getByRole("button", { name: `Back to ${GRAPH_NAME}`, exact: true })).toHaveCount(0);
	await graphTab.click();
	await plan.focus();
	await plan.press("Enter");
	await expect(page.locator(AI_NODE_TAB).getByRole("tab")).toHaveAttribute("aria-selected", "true");
	await expect(graphTab.getByRole("tab")).toHaveAttribute("aria-selected", "false");
});

test("opens an unnamed delegated Agent operation with its exact read-only Conversation Turn", async ({
	page,
}) => {
	resetInteractionFixtureState();
	const child = agentConversation();
	const childTurn = child.recent_turns[0];
	if (!childTurn) throw new Error("Missing delegated Turn fixture");
	const detail = shellOperationDetail();
	detail.operation = { ...detail.operation, operation_id: "delegated_agent_spawn", operation_kind: "tool", tool_id: "tool:agent.spawn", operation_status: "finished", outcome: "success" };
	detail.title = "Investigate the HTTP service"; detail.summary = "Delegated Agent task"; detail.detail_kind = "agent";
	detail.view = { kind: "agent", tool_invocation_id: "delegated_agent_spawn", tool_id: "tool:agent.spawn", operation_status: "finished", has_prompt: false, spawn_state: "created", child_actor_id: "actor_research", child_conversation_id: AGENT_CONVERSATION_ID, child_turn_id: childTurn.turn_id, child_turn_status: childTurn.status };
	detail.evidence_refs = []; detail.content_refs = []; detail.related_refs = []; delete detail.graph_context;
	await page.route(`**/sessions/${SESSION_ID}/operations/delegated_agent_spawn`, route => route.fulfill({ json: detail }));
	const requests: URL[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname.endsWith(`/conversations/${AGENT_CONVERSATION_ID}`))
			requests.push(url);
	});
	await page.route(
		`**/sessions/${SESSION_ID}/elements/${ROOT_ELEMENT_ID}`,
		async (route) => {
			const response = await route.fetch();
			const body = (await response.json()) as { body: ConversationPageDTO };
			const parent = body.body.recent_turns[0];
			if (!parent) throw new Error("Missing parent Turn fixture");
			parent.items.push({
				item_id: "delegated_agent_call",
				conversation_id: CAPTAIN_CONVERSATION_ID,
				item_kind: "tool_call",
				item_ordinal: 100,
				producer_turn_id: parent.turn_id,
				body: { kind: "none" },
				artifact_refs: [],
				created_at: parent.created_at,
				tool: {
					tool_invocation_id: "delegated_agent_spawn",
					tool_id: "tool:agent.spawn",
					operation_status: "finished",
					outcome: "success",
					operation_ref: {
						kind: "operation",
						session_id: SESSION_ID,
						operation_id: "delegated_agent_spawn",
					},
					agent: {
						task_label: "Investigate the HTTP service",
						prompt_available: true,
						spawn_state: "created",
						parent_conversation_id: CAPTAIN_CONVERSATION_ID,
						parent_turn_id: parent.turn_id,
						child_actor_id: "actor_research",
						child_conversation_id: AGENT_CONVERSATION_ID,
						child_turn_id: childTurn.turn_id,
						child_turn_status: childTurn.status,
					},
				},
			});
			await route.fulfill({ response, json: body });
		},
	);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page
		.locator('[data-tool-invocation-id="delegated_agent_spawn"]')
		.getByRole("button", { name: "Open detail" })
		.click();
	await expect(page.locator(".tab.active.tab-kind-operation .tab-label")).toHaveText("Agent");
	await expect(page.locator(`.agent-task-execution .conversation-page[data-conversation-id="${AGENT_CONVERSATION_ID}"]`)).toBeVisible();
	await expect(
		page.getByText("Agent is waiting for the FlowRun result", { exact: true }),
	).toBeVisible();
	await expect(
		page.getByText("Agent is waiting for the FlowRun result", { exact: true }),
	).toBeInViewport();
	await expect(page.locator(".agent-task-execution textarea")).toHaveCount(0);
	await expect(page.locator(".top-bar .conversation-header-toggle")).toHaveCount(0);
	await expect(page.locator(".tab-kind-agent")).toHaveCount(0);
	await expect.poll(() => requests.length).toBe(1);
	expect(requests[0]?.searchParams.get("turn_id")).toBe(childTurn.turn_id);
	expect(requests[0]?.searchParams.get("paging")).toBe("actual");
	expect(requests[0]?.searchParams.get("turn_limit")).toBe("1");
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "delegated-agent-exact-turn.png"),
		fullPage: true,
	});
	await writeDomSnapshot(page, "delegated-agent-exact-turn.html");
});

for (const surface of ["Teammate", "AINode"] as const)
	test(`pages a ${surface} Conversation one actual Turn at a time`, async ({
		page,
	}) => {
		resetInteractionFixtureState();
		const conversationId = AGENT_CONVERSATION_ID;
		const teammateId = "teammate_hidden";
		const requests: Array<number | undefined> = [];
		// Once set, older pages wait until the test releases them, so the held row can be measured in between.
		let holdOlder = false;
		let releaseOlderPage!: () => void;
		const olderPage = new Promise<void>((resolve) => { releaseOlderPage = resolve; });
		await page.route(
			`**/sessions/${SESSION_ID}/elements/tree*`,
			async (route) => {
				const response = await route.fetch();
				const body = await response.json();
				const node = body.nodes.find(
					(entry: { element_id: string }) =>
						entry.element_id === "element_hidden_teammate",
				);
				node.page_ref = {
					page_kind: "teammate",
					element_id: node.element_id,
					target_ref: node.target_ref,
				};
				await route.fulfill({ response, json: body });
			},
		);
		await page.route(
			`**/sessions/${SESSION_ID}/teammates/${teammateId}`,
			(route) =>
				route.fulfill({
					json: {
						status: "ok",
						session_id: SESSION_ID,
						teammate: {
							schema_version: 1,
							teammate_id: teammateId,
							name: "Hidden persona",
							description: "Named Teammate paging fixture",
							definition_hash: "paging_teammate",
							project_relative_path: ".nimblings/teammates/teammate_hidden.md",
							prompt: "Inspect this Conversation",
							participation: {
								actor_count: 1,
								conversation_count: 1,
								open_conversation_count: 1,
								turn_count: 8,
								active_turn_count: 0,
							},
							runtime_actor: {
								actor_id: "actor_research",
								actor_kind: "teammate",
								lifecycle: "active",
								primary_conversation_id: conversationId,
								created_at: "2026-09-25T00:00:00Z",
								updated_at: "2026-09-25T00:00:00Z",
							},
						},
					},
				}),
		);
		await page.route(
			`**/sessions/${SESSION_ID}/conversations/${conversationId}?*`,
			async (route) => {
				const query = new URL(route.request().url()).searchParams;
				expect(query.get("paging")).toBe("actual");
				expect(query.get("turn_limit")).toBe("1");
				expect(query.has("turn_id")).toBe(false);
				// The AINode Tab reads its own node-scoped latest page for its status.
				const tabRead = query.has("node_run_id");
				if (tabRead) {
					expect(surface).toBe("AINode");
					expect(query.get("node_run_id")).toBe(AI_NODE_RUN_ID);
					expect(query.has("before_turn_ordinal")).toBe(false);
				}
				const cursor = query.has("before_turn_ordinal")
					? Number(query.get("before_turn_ordinal"))
					: undefined;
				if (!tabRead) requests.push(cursor);
				if (cursor !== undefined && holdOlder) await olderPage;
				const body = agentConversation();
				const template = body.recent_turns[0];
				if (!template) throw new Error("Missing Teammate Turn template");
				const start = (cursor ?? 9) - 1;
				if (surface === "Teammate")
					body.conversation.owner = {
						kind: "actor",
						actor_id: "actor_research",
						actor_kind: "teammate",
						teammate_id: teammateId,
						lifecycle: "active",
					};
				body.recent_turns = Array.from({ length: 1 }, (_, offset) => {
					const ordinal = start + offset;
					return {
						...template,
						// The Teammate's Turns are one AINode visit: a tinted node segment.
						...(surface === "Teammate" ? { node_run_id: "node_long" } : {}),
						turn_id: `teammate_turn_${ordinal}`,
						turn_ordinal: ordinal,
						status: "completed",
						retry_captain_turn_id: `teammate_turn_${ordinal}`,
						retry_ordinal: 0,
						items: [],
						dependencies: [],
						input_item_id: `teammate_input_${ordinal}`,
						input_item: {
							item_id: `teammate_input_${ordinal}`,
							conversation_id: conversationId,
							item_ordinal: ordinal,
							item_kind: "user_input",
							body: {
								kind: "text",
								text: `${surface} Turn ${ordinal}: ${"Complete historical message. ".repeat(35)}`,
								truncated: false,
								omitted_chars: 0,
								max_chars: 2000,
							},
							artifact_refs: [],
							created_at: template.created_at,
						},
					};
				});
				body.has_older_turns = start > 1;
				body.next_before_turn_ordinal = start > 1 ? start : undefined;
				await route.fulfill({ json: body });
			},
		);
		await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
		if (surface === "Teammate") {
			await page.locator(".tree-title", { hasText: "Hidden persona" }).click();
			await expect(page.locator(".teammate-conversation-page h2")).toHaveText(
				"Hidden persona",
			);
		} else {
			await openAINodeHarness(page);
		}
		await expect(
			page.locator('[data-item-id="teammate_input_8"]'),
		).toBeAttached();
		await expect(
			page.locator('[data-item-id="teammate_input_8"]'),
		).toBeInViewport();
		// The first read is the latest Turn alone; earlier Turns are read only to fill the screen.
		expect(requests[0]).toBeUndefined();
		await expect(
			page.locator('[data-item-id="teammate_input_1"]'),
		).toHaveCount(0);
		await page.locator('[data-item-id="teammate_input_8"]').evaluate((element) => {
			(window as unknown as { keptRow?: Element }).keptRow = element;
		});
		const viewport = page.locator(".conversation-history-viewport");
		const loadedOrdinals = () => page.locator('[data-item-id^="teammate_input_"]').evaluateAll((rows) =>
			rows.map((row) => Number(row.getAttribute("data-item-id")?.replace("teammate_input_", ""))));
		await expect.poll(async () => (await loadedOrdinals()).length).toBeGreaterThan(0);
		// Hold the next older page, scroll to the top, and read the oldest loaded row while it is on its way.
		holdOlder = true;
		const heldFrom = Math.min(...await loadedOrdinals());
		const requestsBefore = requests.length;
		await viewport.evaluate((element) => { element.scrollTop = 0; });
		await expect.poll(() => requests.length).toBeGreaterThan(requestsBefore);
		expect(requests.at(-1)).toBe(heldFrom);
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		const topBefore = await page.locator(`[data-item-id="teammate_input_${heldFrom}"]`).evaluate((element) => element.getBoundingClientRect().top);
		releaseOlderPage();
		await expect(
			page.locator(`[data-item-id="teammate_input_${heldFrom - 1}"]`),
		).toBeAttached();
		// The row being read stays where it was, and every loaded row stays mounted.
		const topAfter = await page.locator(`[data-item-id="teammate_input_${heldFrom}"]`).evaluate((element) => element.getBoundingClientRect().top);
		expect(Math.abs(topAfter - topBefore)).toBeLessThanOrEqual(1);
		expect(await page.locator('[data-item-id="teammate_input_8"]').evaluate((element) =>
			element === (window as unknown as { keptRow?: Element }).keptRow)).toBe(true);
		// Keep scrolling up until the first Turn is in; each read asks for the Turn before the oldest one held.
		await expect.poll(async () => {
			await viewport.evaluate((element) => { element.scrollTop = 0; });
			return page.locator('[data-item-id="teammate_input_1"]').count();
		}).toBe(1);
		expect(requests.slice(1)).toEqual(Array.from({ length: requests.length - 1 }, (_, index) => 8 - index));
		if (surface === "Teammate")
			await expect(page.locator(".conversation-segment-label")).toHaveCount(1);
		for (let ordinal = 1; ordinal <= 8; ordinal++)
			await expect(
				page.locator(`[data-item-id="teammate_input_${ordinal}"]`),
			).toHaveCount(1);
		await expect(
			// Both conversations are in the Plan graph node's room, so both offer the node's message box.
			page.getByPlaceholder("Guide Plan graph · it reads this before its next step"),
		).toBeEditable();
		await page.getByRole("button", { name: "Back to latest" }).click();
		await expect(
			page.locator('[data-item-id="teammate_input_8"]'),
		).toBeInViewport();
		await page.screenshot({
			path: join(
				EVIDENCE_DIR,
				"screenshots",
				`${surface.toLowerCase()}-conversation-pages.png`,
			),
			fullPage: true,
		});
		await writeDomSnapshot(
			page,
			`${surface.toLowerCase()}-conversation-pages.html`,
		);
	});

test("manages Teammate definitions through command routes", async ({
	page,
}) => {
	expectResourceConsoleErrors(page, 404, 1);
	fixtureState.teammates.delete(CREATED_TEAMMATE_ID);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.getByRole("button", { name: "Teammates", exact: true }).click();
	await expect(
		page.getByRole("heading", { name: "Teammate definitions" }),
	).toBeVisible();
	await expect(page.getByRole("button", { name: /Developer/ })).toBeVisible();

	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(page.getByText("Refresh requested.")).toBeVisible();

	await page.getByRole("button", { name: "New teammate" }).click();
	await expect(
		page.locator(".teammate-editor").getByLabel("ID", { exact: true }),
	).toHaveCount(0);
	await page.locator(".teammate-editor").getByLabel("Name").fill("Reviewer");
	await page
		.locator(".teammate-editor")
		.getByLabel("Description")
		.fill("Reviews implementation changes and flags regressions.");
	await page
		.locator(".teammate-editor")
		.getByLabel("Prompt", { exact: false })
		.fill(
			"Review changes for correctness, maintainability, and test coverage.",
		);
	await page
		.locator(".teammate-editor")
		.getByLabel("Tags")
		.fill("review, quality");
	await page.locator(".teammate-editor").getByLabel("Max turns").fill("4");
	await page.getByRole("button", { name: "Create" }).click();
	await expect(page.getByRole("button", { name: /Reviewer/ })).toBeVisible();
	await expect(page.getByText("Teammate created.")).toBeVisible();

	await page
		.locator(".teammate-editor")
		.getByLabel("Prompt", { exact: false })
		.fill("Review changes for correctness, regressions, and durable evidence.");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Teammate saved.")).toBeVisible();
	await expect
		.poll(() => fixtureState.teammates.get(CREATED_TEAMMATE_ID)?.prompt)
		.toContain("durable evidence");

	await waitForStablePaint(page);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "teammate-editor.png"),
	});
	await writeDomSnapshot(page, "teammate-editor.html");

	await page.getByRole("button", { name: "Delete" }).click();
	await expect(page.getByRole("button", { name: /Reviewer/ })).toHaveCount(0);
	await expect(page.getByText("Teammate deleted.")).toBeVisible();
});

test("shows the missing session state without adding extra URL state", async ({
	page,
}) => {
	// Session, live, navigation tree and the Teammate registry read each 404.
	expectResourceConsoleErrors(page, 404, 4);
	await page.goto(`${baseUrl}/ui?session=missing_session`);
	await expect(
		page.getByRole("heading", { name: "Session not found" }),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Choose session" }),
	).toBeVisible();
	const url = new URL(page.url());
	expect([...url.searchParams.keys()]).toEqual(["session"]);
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "missing-session.png"),
		fullPage: true,
	});
	await writeDomSnapshot(page, "missing-session.html");
});

test("keeps last good data after live invalidation exposes an unavailable read model", async ({
	page,
}) => {
	expectResourceConsoleErrors(page, 503, 4);
	fixtureState.treeUnavailable = false;
	const readsBefore = fixtureState.treeReads;
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await expect(page.getByText("Captain request accepted")).toBeVisible();
	await expect(page.getByText("Graphs", { exact: true })).toBeVisible();
	await expect
		.poll(() => serverPushBus?.getSubscriberCount(SESSION_ID) ?? 0)
		.toBeGreaterThan(0);
	await expect(page.locator(".live-pill")).toHaveCount(0);

	fixtureState.treeUnavailable = true;
	publishTargetUpdated();

	await expect(
		page.getByText("Reload failed; showing last available data."),
	).toBeVisible({ timeout: testTime(15000) });
	await expect(
		page.getByLabel("Session Tree").getByRole("button", { name: "Captain agent" }),
	).toBeVisible();
	await expect(page.getByText("Graphs", { exact: true })).toBeVisible();
	await expect.poll(() => fixtureState.treeReads).toBeGreaterThan(readsBefore);
	await waitForStablePaint(page);
	await page.screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "read-error-last-good.png"),
		fullPage: true,
	});
	await writeDomSnapshot(page, "read-error-last-good.html");

	fixtureState.treeUnavailable = false;
	publishTargetUpdated();
	await expect(
		page.getByText("Reload failed; showing last available data."),
	).toHaveCount(0);
	await expect(page.locator(".live-pill")).toHaveCount(0);
});

test("keeps the FlowRun page still during updates and shows current work from the timeline", async ({
	page,
}) => {
	fixtureState.progressExtraVisitCount = 100;
	try {
		await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
		await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
		await expect(page.locator(".flow-run-state-page")).toBeVisible();
		const visitCount = () => page.locator(".flow-chart-seg[data-visit-id]").evaluateAll((bars) =>
			new Set(bars.map((bar) => bar.getAttribute("data-visit-id"))).size);
		await expect.poll(visitCount).toBe(103);
		// A hundred visits of one node stay on its one row: the page does not grow with them.
		expect(await page.locator(".flow-chart-row").count()).toBeLessThan(12);
		
		const scroller = page.locator(".content-surface");
		const heldScrollTop = await scroller.evaluate((element) => {
			element.scrollTop = Math.min(200, element.scrollHeight - element.clientHeight);
			element.dispatchEvent(new Event("scroll"));
			return element.scrollTop;
		});
		fixtureState.progressExtraVisitCount = 104;
		publishFlowTimelineUpdated();
		await expect.poll(visitCount).toBe(107);
		await expect
			.poll(() => scroller.evaluate((element) => element.scrollTop))
			.toBeGreaterThanOrEqual(heldScrollTop - 4);
		await expect
			.poll(() => scroller.evaluate((element) => element.scrollTop))
			.toBeLessThanOrEqual(heldScrollTop + 4);

		// Current work is selected by default; picking another step keeps it, Current goes back.
		const detail = page.locator(".flow-step-detail");
		await expect(detail).toContainText("Plan graph");
		await page.locator(".flow-chart-seg[data-visit-id]").first().click();
		await expect(page.getByRole("button", { name: /Follow/ })).toHaveAttribute("aria-pressed", "false");
		const current = page.getByRole("button", { name: /^Current/ });
		if (await current.count()) {
			await current.click();
			await expect(page.locator(".flow-chart-seg.selected").first()).toBeInViewport();
		}
		await page.locator(".flow-chart-frame").focus();
		await page.keyboard.press("Home");
		await page.keyboard.press("]");
		await expect(page.locator(".flow-chart-seg.selected")).not.toHaveCount(0);
		await expect(detail).not.toContainText("Click a bar");
	} finally {
		fixtureState.progressExtraVisitCount = 0;
		publishFlowTimelineUpdated();
	}
});

test("keeps the selected tab stable while FlowRun live updates arrive", async ({
	page,
}) => {
	fixtureState.progressExtraVisitCount = 0;
	try {
		await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
		await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
		await expect(page.locator(".flow-run-state-page")).toBeVisible();

		await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
		await expect(page.locator("[data-testid='graph-canvas']")).toBeVisible();
		await expect(page.locator(".tab.active")).toContainText(GRAPH_NAME);

		fixtureState.progressExtraVisitCount = 8;
		publishFlowTimelineUpdated();
		await expect(page.locator("[data-testid='graph-canvas']")).toBeVisible();
		await expect(page.locator(".tab.active")).toContainText(GRAPH_NAME);
		await expect(page.locator(".flow-run-state-page")).toHaveCount(0);
	} finally {
		fixtureState.progressExtraVisitCount = 0;
		publishFlowTimelineUpdated();
	}
});

test("loads Conversation history by actual Turn and holds the visible row during prepend", async ({
	page,
}) => {
	const runtime = await startStorageBackedWebUi();
	const requestCursors: Array<number | undefined> = [];
	let releaseOlder: () => void = () => undefined;
	const olderGate = new Promise<void>((resolve) => {
		releaseOlder = resolve;
	});
	let releaseDelayedOlder: () => void = () => undefined;
	const delayedOlderGate = new Promise<void>((resolve) => {
		releaseDelayedOlder = resolve;
	});
	let resolveDelayedResponse: () => void = () => undefined;
	const delayedResponseDone = new Promise<void>((resolve) => {
		resolveDelayedResponse = resolve;
	});
	let delayedMarkerId: string | undefined;
	let delayNextOlder = false;
	let holdOlder = false;
	let failOlderCursor: number | undefined;
	// Keep the driver and route callback on the same mutable fixture state.
	// In repeated Bun runs the captured scalar could stay at 53 after the driver set 61.
	const history = { latestEnd: 53 };
	try {
		await page.route(
			`**/sessions/${STORAGE_SESSION_ID}/conversations/${STORAGE_CAPTAIN_CONVERSATION_ID}*`,
			async (route) => {
				const query = new URL(route.request().url()).searchParams;
				if (query.get("paging") !== "actual") return route.continue();
				const before = query.get("before_turn_ordinal");
				const cursor = before ? Number(before) : undefined;
				requestCursors.push(cursor);
				if (cursor !== undefined && cursor === failOlderCursor) {
					failOlderCursor = undefined;
					return route.fulfill({
						status: 200,
						contentType: "application/json",
						body: JSON.stringify({
							status: "unavailable",
							reason: "Controlled history read failure",
						}),
					});
				}
				if (cursor !== undefined && holdOlder) await olderGate;
				const delayedResponse = cursor !== undefined && delayNextOlder;
				if (delayedResponse) {
					delayNextOlder = false;
				}
				// The real latest page is only the template for the synthetic Turns.
				const templateUrl = new URL(route.request().url());
				for (const name of ["before_turn_ordinal", "from_turn_ordinal", "from_item_ordinal", "before_item_ordinal"]) templateUrl.searchParams.delete(name);
				const original = await route.fetch({ url: templateUrl.toString() });
				const body = (await original.json()) as ConversationPageDTO;
				const template = body.recent_turns.at(-1);
				const templateInput = template?.input_item;
				if (!template || !templateInput)
					throw new Error("Storage fixture has no input Turn");
				// As the server does: the newest `turn_limit` Turns before the cursor, or every Turn from `from_turn_ordinal` on.
				const fromTurn = query.get("from_turn_ordinal");
				const end = fromTurn ? history.latestEnd : cursor ?? history.latestEnd;
				const start = fromTurn ? Math.min(Number(fromTurn), history.latestEnd - 1) : Math.max(1, end - Number(query.get("turn_limit") ?? 4));
				body.recent_turns = Array.from({ length: end - start }, (_, index) => {
					const ordinal = start + index;
					const itemId = `${delayedResponse ? "stale-" : ""}lazy-input-${ordinal}`;
					return {
						...template,
						turn_id: `lazy-turn-${ordinal}`,
						turn_ordinal: ordinal,
						retry_captain_turn_id: `lazy-turn-${ordinal}`,
						status: "completed" as const,
						input_item_id: itemId,
						input_item: {
							...templateInput,
							item_id: itemId,
							body: {
								kind: "text" as const,
								text:
									ordinal === 49
										? "Turn 49"
										: `Turn ${ordinal}\n${Array.from({ length: 24 }, (_, line) => `History line ${line}`).join("\n")}`,
								truncated: false,
								omitted_chars: 0,
								max_chars: 16384,
							},
						},
						items:
							ordinal === 49
								? [
										{
											...templateInput,
											item_id: "hidden-tool-49",
											item_kind: "tool_call" as const,
											item_ordinal: 100,
											producer_turn_id: "lazy-turn-49",
											body: { kind: "none" as const },
											tool: {
												tool_invocation_id: "hidden-invocation-49",
												tool_id: "tool:ai_node.complete",
												operation_status: "finished" as const,
												outcome: "success",
												operation_ref: {
													kind: "operation" as const,
													session_id: STORAGE_SESSION_ID,
													operation_id: "hidden-invocation-49",
												},
											},
										},
									]
								: [],
						dependencies: [],
					};
				});
				body.has_older_turns = start > 1;
				body.next_before_turn_ordinal = start > 1 ? start : undefined;
				body.pending_input_requests = [];
				body.queued_inputs = [];
				if (delayedResponse) {
					delayedMarkerId = `stale-lazy-input-${start}`;
				await delayedOlderGate;
				}
				try {
					await route.fulfill({
						status: 200,
						contentType: "application/json",
						body: JSON.stringify(body),
					});
				} finally {
					if (delayedResponse) resolveDelayedResponse();
				}
			},
		);
		await page.goto(`${runtime.baseUrl}/ui?session=${STORAGE_SESSION_ID}`);
		const viewport = page.locator(".conversation-history-viewport").first();
		await expect(page.locator('[data-item-id="lazy-input-52"]')).toBeAttached();
		const olderCursors = () => requestCursors.filter((cursor) => cursor !== undefined);
		const loadedOrdinals = () => page.locator('[data-item-id^="lazy-input-"]').evaluateAll((rows) =>
			rows.map((row) => Number(row.getAttribute("data-item-id")?.replace("lazy-input-", ""))));
		const oldestLoaded = async () => Math.min(...await loadedOrdinals());
		// A scroll event even when already at the top, as a reader pushing upward produces.
		const scrollToTop = () => viewport.evaluate((element) => { element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
		const scrollUpUntil = async (ready: () => Promise<boolean>) => expect.poll(async () => {
			await scrollToTop();
			return ready();
		}, { timeout: testTime(30_000), intervals: [100] }).toBe(true);
		// The first read is the newest Turn; earlier Turns are read one at a time, only to fill the screen.
		await expect(page.locator('[data-item-id="lazy-input-45"]')).toHaveCount(0);
		// Let the reads that fill the screen finish: one row per Turn read.
		await expect.poll(async () => (await loadedOrdinals()).length === olderCursors().length + 1
			&& (await page.locator(".conversation-history-loading").count()) === 0).toBe(true);
		// Hold the next older Turn, scroll up, and measure the row being read while it is on its way.
		holdOlder = true;
		const heldFrom = await oldestLoaded();
		const readsBefore = olderCursors().length;
		await scrollToTop();
		await expect.poll(() => olderCursors().length).toBeGreaterThan(readsBefore);
		expect(olderCursors().at(-1)).toBe(heldFrom);
		const anchor = page.locator(`[data-item-id="lazy-input-${heldFrom}"]`);
		const beforeY = await anchor.evaluate((element) => element.getBoundingClientRect().top);
		releaseOlder();
		await expect(page.locator(`[data-item-id="lazy-input-${heldFrom - 1}"]`)).toBeAttached();
		const afterY = await anchor.evaluate((element) => element.getBoundingClientRect().top);
		expect(Math.abs(afterY - beforeY)).toBeLessThanOrEqual(1);
		// Page back to the first Turn; each read asks for the Turn before the oldest one held.
		await scrollUpUntil(async () => (await page.locator('[data-item-id="lazy-input-1"]').count()) === 1);
		const cursors = olderCursors();
		expect(cursors.every((cursor, index) => index === 0 || cursor === (cursors[index - 1] ?? 0) - 1)).toBe(true);
		for (let ordinal = 1; ordinal <= 52; ordinal += 1) {
			await expect(
				page.locator(`[data-item-id="lazy-input-${ordinal}"]`),
			).toHaveCount(1);
		}
		// The internal completion call of Turn 49 is not a transcript row.
		await expect(page.locator('[data-tool-invocation-id="hidden-invocation-49"]')).toHaveCount(0);
		const remembered = page.locator('[data-item-id="lazy-input-5"]');
		await remembered.evaluate((element) =>
			element.scrollIntoView({ block: "start" }),
		);
		const relativeTop = async () =>
			remembered.evaluate(
				(element) =>
					element.getBoundingClientRect().top -
					(document
						.querySelector(".conversation-history-viewport")
						?.getBoundingClientRect().top ?? 0),
			);
		const savedTop = await relativeTop();
		await page
			.locator(".tree-title", {
				hasText: "Storage-backed WebUI validation graph",
			})
			.click();
		await page.locator(".tab.tab-kind-captain").click();
		await expect(remembered).toBeAttached();
		await expect.poll(relativeTop).toBeGreaterThan(savedTop - 3);
		expect(Math.abs((await relativeTop()) - savedTop)).toBeLessThanOrEqual(2);
		// A row above the viewport grows far enough to cross its former top.
		// The visible Turn remains anchored while ResizeObserver catches up.
		const beforeGrowth = await relativeTop();
		await page.locator('[data-item-id="lazy-input-4"]').evaluate((element) => {
			if (element instanceof HTMLElement)
				element.style.minHeight = `${element.getBoundingClientRect().height + 600}px`;
		});
		await expect.poll(async () => Math.abs((await relativeTop()) - beforeGrowth)).toBeLessThanOrEqual(2);
		// An older response that arrives after a reset belongs to the old
		// history generation. It must not attach to the new latest window.
		await page.getByRole("button", { name: "Back to latest" }).click();
		await expect(page.locator('[data-item-id="lazy-input-52"]')).toBeAttached();
		// Back to latest drops the history read so far.
		await expect(page.locator('[data-item-id="lazy-input-5"]')).toHaveCount(0);
		// Read back a few Turns, then leave an older read on its way and return to the latest.
		await scrollUpUntil(async () => (await loadedOrdinals()).length >= 4
			&& (await page.getByRole("button", { name: "Back to latest" }).count()) === 1);
		delayNextOlder = true;
		await scrollUpUntil(async () => /^stale-lazy-input-\d+$/.test(delayedMarkerId ?? ""));
		await page.getByRole("button", { name: "Back to latest" }).click();
		releaseDelayedOlder();
		await delayedResponseDone;
		await page.evaluate(() => new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		));
		await expect(page.locator(`[data-item-id="${delayedMarkerId}"]`)).toHaveCount(0);
		await scrollUpUntil(async () => (await page.locator('[data-item-id="lazy-input-45"]').count()) === 1);
		await page.locator('[data-item-id="lazy-input-45"]').evaluate((element) =>
			element.scrollIntoView({ block: "start" }),
		);
		await expect(page.getByRole("button", { name: "Back to latest" })).toBeVisible();
		// New Turns while the reader is away join the held history without a gap: the refresh
		// reads from the newest held Turn on. The reader stays where they were.
		// Count from here: whether "Back to latest" above re-read the latest page depends on how
		// long the test took (reads older than 1.5 s are refetched), not on product behaviour.
		const latestReads = () => requestCursors.filter((cursor) => cursor === undefined).length;
		const latestReadsBeforeLeaving = latestReads();
		await page
			.locator(".tree-title", {
				hasText: "Storage-backed WebUI validation graph",
			})
			.click();
		history.latestEnd = 61;
		await page.waitForTimeout(1600);
		await page.locator(".tab.tab-kind-captain").click();
		// Coming back reads the latest Turns exactly once.
		await expect.poll(latestReads).toBe(latestReadsBeforeLeaving + 1);
		await expect(page.locator('[data-item-id="lazy-input-45"]')).toBeAttached();
		for (let ordinal = 45; ordinal <= 60; ordinal += 1)
			await expect(page.locator(`[data-item-id="lazy-input-${ordinal}"]`)).toHaveCount(1);
		await page.getByRole("button", { name: "Back to latest" }).click();
		await expect(page.locator('[data-item-id="lazy-input-60"]')).toBeInViewport();
		await expect(page.locator('[data-item-id="lazy-input-45"]')).toHaveCount(0);
		const latestReadsBeforeSecondLeave = latestReads();
		await page
			.locator(".tree-title", {
				hasText: "Storage-backed WebUI validation graph",
			})
			.click();
		history.latestEnd = 69;
		await page.waitForTimeout(1600);
		await page.locator(".tab.tab-kind-captain").click();
		await expect.poll(latestReads).toBe(latestReadsBeforeSecondLeave + 1);
		await expect(page.locator('[data-item-id="lazy-input-68"]')).toBeAttached();
		// A failed older read retains the existing range and exposes a retry.
		failOlderCursor = await oldestLoaded();
		const failedBefore = failOlderCursor;
		await scrollUpUntil(async () => (await page.getByRole("alert").count()) > 0);
		await expect(page.getByRole("alert")).toContainText(
			"Could not load older messages.",
		);
		await expect(page.locator(`[data-item-id="lazy-input-${failedBefore}"]`)).toHaveCount(1);
		await expect(page.locator(`[data-item-id="lazy-input-${failedBefore - 1}"]`)).toHaveCount(0);
		await page.getByRole("button", { name: "Retry", exact: true }).click();
		await expect(page.locator(`[data-item-id="lazy-input-${failedBefore - 1}"]`)).toHaveCount(1);
		await expect(page.getByRole("alert")).toHaveCount(0);
		const composer = page.getByPlaceholder(
			"Ask Captain anything, or describe a Graph you want",
		);
		await composer.fill("Unsent pagination draft");
		await composer.focus();
		const beforeDraftScroll = await oldestLoaded();
		await viewport.evaluate((element) => {
			element.scrollTop = 0;
		});
		await expect(page.locator(`[data-item-id="lazy-input-${beforeDraftScroll - 1}"]`)).toBeAttached();
		await expect(composer).toHaveValue("Unsent pagination draft");
		await expect(composer).toBeFocused();
		await expect(
			page.getByRole("button", { name: "Back to latest" }),
		).toBeVisible();
		await page.screenshot({
			path: join(EVIDENCE_DIR, "screenshots", "conversation-history-wide.png"),
			fullPage: true,
		});
		await writeDomSnapshot(page, "conversation-history-wide.html");
		await page.setViewportSize({ width: 720, height: 800 });
		await expect(
			page.getByRole("button", { name: "Back to latest" }),
		).toBeVisible();
		await expect(composer).toHaveValue("Unsent pagination draft");
		await expect(composer).toBeFocused();
		const geometry = await viewport.evaluate((element) => ({
			viewportWidth: element.clientWidth,
			transcriptWidth: element.scrollWidth,
			documentWidth: document.documentElement.clientWidth,
			documentScrollWidth: document.documentElement.scrollWidth,
		}));
		expect(geometry.transcriptWidth).toBeLessThanOrEqual(
			geometry.viewportWidth + 1,
		);
		expect(geometry.documentScrollWidth).toBeLessThanOrEqual(
			geometry.documentWidth + 1,
		);
		await test
			.info()
			.attach("conversation-history-narrow-geometry", {
				body: JSON.stringify(geometry),
				contentType: "application/json",
			});
		await page.screenshot({
			path: join(
				EVIDENCE_DIR,
				"screenshots",
				"conversation-history-narrow.png",
			),
			fullPage: true,
		});
		await writeDomSnapshot(page, "conversation-history-narrow.html");
	} finally {
		releaseOlder();
		releaseDelayedOlder();
		await page.goto("about:blank");
		await runtime.close();
	}
});

test("keeps a sent message and confirmed growing reply at the bottom without moving a history reader", async ({ page }) => {
	test.setTimeout(testTime(90_000));
	const message = "Scroll follow regression: send from the latest position.";
	let clientCommandId = "";
	let confirmed = false;
	let replyLines = 1;
	let releasePost = () => {};
	const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
	// Match the product Captain page's separate, push-refreshed conversation read.
	await page.route(`**/sessions/${SESSION_ID}/elements/${ROOT_ELEMENT_ID}`, async route => {
		const response = await route.fetch();
		const element = await response.json();
		await route.fulfill({ response, json: {
			...element, body: { kind: "captain_agent", conversation_id: CAPTAIN_CONVERSATION_ID },
		} });
	});
	await page.route(
		url => url.pathname === `/sessions/${SESSION_ID}/conversations/${CAPTAIN_CONVERSATION_ID}`,
		async route => {
			const response = await route.fetch();
			const body = await response.json() as ConversationPageDTO;
			const template = body.recent_turns.at(-1);
			const input = template?.input_item;
			if (!template || !input) throw new Error("Missing controlled history template");
			const older = {
				...template, turn_id: "scroll-turn-1", turn_ordinal: 1, status: "completed" as const,
				input_item_id: "scroll-input-1", final_result_preview: undefined,
				input_item: { ...input, item_id: "scroll-input-1", body: {
					kind: "text" as const, text: "Earlier history line.\n\n".repeat(90),
					truncated: false, omitted_chars: 0, max_chars: 10000,
				} }, items: [],
			};
			body.recent_turns = [older];
			if (confirmed) body.recent_turns.push({
				...template, turn_id: "scroll-turn-2", turn_ordinal: 2, status: "completed",
				input_item_id: "scroll-input-2", final_result_preview: undefined,
				input_item: { ...input, item_id: "scroll-input-2", accepted_client_command_id: clientCommandId,
					accepted_command_id: clientCommandId,
					body: { kind: "text", text: message, truncated: false, omitted_chars: 0, max_chars: 10000 },
				},
				items: [{ ...input, item_id: "scroll-reply", item_kind: "assistant_output", item_ordinal: 2,
					body: { kind: "text", text: "Confirmed reply growth.\n\n".repeat(replyLines) + `Reply tail ${replyLines}`,
						truncated: false, omitted_chars: 0, max_chars: 20000 } }],
			});
			body.has_older_turns = false;
			delete body.next_before_turn_ordinal;
			await route.fulfill({ response, json: body });
		},
	);
	await page.route("**/captain-turns", async route => {
		clientCommandId = route.request().postDataJSON().client_command_id;
		await postGate;
		confirmed = true;
		await route.fulfill({ json: {
			status: "completed", command_id: clientCommandId, command_type: "captain.send_message",
			result_ref: { kind: "message", session_id: SESSION_ID, message_id: "scroll-input-2" },
			read_model_hint: { kind: "conversation_page", session_id: SESSION_ID, conversation_id: CAPTAIN_CONVERSATION_ID },
		} });
	});
	try {
		await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
		const viewport = page.locator(".conversation-history-viewport");
		const composer = page.getByPlaceholder("Ask Captain anything, or describe a Graph you want");
		await expect(composer).toBeInViewport({ ratio: 1 });
		await expect(viewport.locator('[data-item-id="scroll-input-1"]')).toBeAttached();
		await expect.poll(() => viewport.evaluate(
			element => element.scrollHeight > element.clientHeight,
		)).toBe(true);
		await expect.poll(() => bottomScrollDistance(viewport)).toBeLessThanOrEqual(2);
		await composer.fill(message);
		await page.getByRole("button", { name: "Send", exact: true }).click();
		const optimistic = viewport.locator(".optimistic-message").filter({ hasText: message });
		await expect(optimistic).toHaveCount(1);
		await expect(optimistic).toBeInViewport({ ratio: 1 });
		await expect.poll(() => bottomScrollDistance(viewport)).toBeLessThanOrEqual(2);
		await expect(composer).toBeInViewport({ ratio: 1 });
		releasePost();
		const normalized = viewport.locator('[data-item-id="scroll-input-2"]');
		await expect(normalized).toContainText(message);
		await expect(optimistic).toHaveCount(0);
		await expect(viewport.getByText("Reply tail 1", { exact: true })).toBeInViewport({ ratio: 1 });
		await expect.poll(() => bottomScrollDistance(viewport)).toBeLessThanOrEqual(2);
		replyLines = 60;
		publishCaptainConversationUpdated();
		await expect(viewport.getByText("Reply tail 60", { exact: true })).toBeInViewport({ ratio: 1 });
		await expect.poll(() => bottomScrollDistance(viewport)).toBeLessThanOrEqual(2);
		await expect(composer).toBeInViewport({ ratio: 1 });
		await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "send-confirmed-follow-bottom.png") });
		await viewport.evaluate(element => { element.scrollTop = 220; });
		await expect(page.getByRole("button", { name: "Back to latest" })).toBeVisible();
		const heldTop = await viewport.evaluate(element => element.scrollTop);
		replyLines = 75;
		publishCaptainConversationUpdated();
		await expect(viewport.getByText("Reply tail 75", { exact: true })).toBeAttached();
		await waitForStablePaint(page);
		const movedBy = Math.abs(await viewport.evaluate(element => element.scrollTop) - heldTop);
		expect(movedBy).toBeLessThanOrEqual(2);
		expect(await bottomScrollDistance(viewport)).toBeGreaterThan(100);
		await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "send-growth-keeps-history-reader.png") });
	} finally {
		releasePost();
		await page.goto("about:blank");
	}
});

for (const width of [1200, 720])
	test(`shows Captain latest and composer while preserving restored scroll at ${width}px`, async ({
		page,
	}) => {
		const runtime = await startStorageBackedWebUi();
		try {
			await page.setViewportSize({ width, height: 800 });
			await page.route(
				`**/sessions/${STORAGE_SESSION_ID}/conversations/${STORAGE_CAPTAIN_CONVERSATION_ID}?*`,
				async (route) => {
					const response = await route.fetch();
					const body = (await response.json()) as ConversationPageDTO;
					const first = body.recent_turns[0]?.input_item;
					if (first)
						first.body = {
							kind: "text",
							// Tall enough to scroll at 1200px now that the person's bubble may be 960px wide.
							text: "Earlier message. ".repeat(400),
							truncated: false,
							omitted_chars: 0,
							max_chars: 10000,
						};
					await route.fulfill({ response, json: body });
				},
			);
			await page.goto(`${runtime.baseUrl}/ui?session=${STORAGE_SESSION_ID}`);
			const composer = page.getByPlaceholder(
				"Ask Captain anything, or describe a Graph you want",
			);
			const send = page
				.locator(".ordered-conversation-composer")
				.getByRole("button", { name: "Send", exact: true });
			const last = page.getByText(
				"Verified the history: request, implementation plan, file creation result, follow-up change, and final run instructions are all visible.",
				{ exact: true },
			);
			const viewport = page.locator(".conversation-history-viewport");
			const surface = page.locator(".content-surface");
			await expect(composer).toBeAttached();
			await expect(composer).toBeInViewport({ ratio: 1 });
			await expect(send).toBeInViewport({ ratio: 1 });
			await expect(last).toBeInViewport({ ratio: 1 });
			await page.screenshot({
				path: join(
					EVIDENCE_DIR,
					"screenshots",
					`captain-initial-latest-${width}.png`,
				),
			});
			await writeDomSnapshot(page, `captain-initial-latest-${width}.html`);
			await surface.evaluate((element) => {
				element.scrollTop = 0;
			});
			// Grow the page above the history (it has no header line now) by a test-owned spacer.
			await page.locator(".conversation-page").first().evaluate((element) => {
				let spacer = element.querySelector<HTMLElement>(":scope > .test-top-spacer");
				if (!spacer) { spacer = document.createElement("div"); spacer.className = "test-top-spacer"; element.prepend(spacer); }
				spacer.style.height = "40px";
			});
			await waitForStablePaint(page);
			expect(await surface.evaluate((element) => element.scrollTop)).toBe(0);
			await viewport.evaluate((element) => {
				element.scrollTop = 220;
			});
			await surface.evaluate((element) => {
				element.scrollTop = 0;
			});
			await expect(
				page.getByRole("button", { name: "Back to latest" }),
			).toBeAttached();
			// Grow the page above the history (it has no header line now) by a test-owned spacer.
			await page.locator(".conversation-page").first().evaluate((element) => {
				let spacer = element.querySelector<HTMLElement>(":scope > .test-top-spacer");
				if (!spacer) { spacer = document.createElement("div"); spacer.className = "test-top-spacer"; element.prepend(spacer); }
				spacer.style.height = "80px";
			});
			await waitForStablePaint(page);
			expect(await surface.evaluate((element) => element.scrollTop)).toBe(0);
			expect(await viewport.evaluate((element) => element.scrollTop)).toBe(220);
			await page
				.locator(".tree-title", {
					hasText: "Storage-backed WebUI validation graph",
				})
				.click();
			await page.locator(".tab.tab-kind-captain").click();
			await waitForStablePaint(page);
			expect(await surface.evaluate((element) => element.scrollTop)).toBe(0);
			expect(await viewport.evaluate((element) => element.scrollTop)).toBe(220);
			await page.getByRole("button", { name: "Back to latest" }).click();
			await expect(composer).toBeInViewport({ ratio: 1 });
			await expect(send).toBeInViewport({ ratio: 1 });
			await expect(last).toBeInViewport({ ratio: 1 });
			expect(
				await viewport.evaluate(
					(element) =>
						element.scrollHeight - element.scrollTop - element.clientHeight,
				),
			).toBeLessThanOrEqual(2);
			await page.screenshot({
				path: join(
					EVIDENCE_DIR,
					"screenshots",
					`captain-return-latest-${width}.png`,
				),
			});
		} finally {
			await page.goto("about:blank");
			await runtime.close();
		}
	});

test("renders the WebUI against storage-backed AppServer read routes", async ({
	page,
}) => {
	const runtime = await startStorageBackedWebUi();
	try {
		await page.goto(`${runtime.baseUrl}/ui?session=${STORAGE_SESSION_ID}`);
		await expect(
			page.getByText("Storage-backed request accepted"),
		).toBeVisible();
		await expect(
			page.locator(".tree-title", {
				hasText: "Storage-backed WebUI validation graph",
			}),
		).toBeVisible();
		await waitForStablePaint(page);
		await page.locator(".main-panel").screenshot({
			path: join(EVIDENCE_DIR, "screenshots", "storage-captain-conversation.png"),
		});
		await writeDomSnapshot(page, "storage-captain-conversation.html");

		await page
			.locator(".tree-title", {
				hasText: "Storage-backed WebUI validation graph",
			})
			.click();
		const graphCanvas = page.locator("[data-testid='graph-canvas']");
		await expect(graphCanvas).toBeVisible();
		await expect(
			page.locator(".graph-node-title", { hasText: "Design Java HTTP server" }),
		).toBeVisible();
		await waitForStablePaint(page);
		await graphCanvas.screenshot({
			path: join(EVIDENCE_DIR, "screenshots", "storage-graph-area.png"),
		});

		await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
		await expect(page.locator(".flow-run-state-page")).toBeVisible();
		await expect(page.locator(".flow-chart-seg").first()).toBeVisible();
		await expect(
			page.locator(".flow-event-history, .timeline-row"),
		).toHaveCount(0);
		const succeededAINodeRow = await openStep(page, "Design Java HTTP server");
		await expect(
			succeededAINodeRow
				.locator('[data-node-run-id="node_run_webui_storage_ai"]')
				.last(),
		).toHaveAttribute("data-lifecycle-status", "succeeded");
		expect(
			await succeededAINodeRow
				.locator("[data-node-run-id]")
				.evaluateAll((items) =>
					items.map((item) => item.getAttribute("data-lifecycle-status")),
				),
		).toEqual(["ready", "running", "succeeded"]);
		await expect(page.getByText("flow.node_result.recorded")).toHaveCount(0);
		await expect(
			page.getByText("ToolInvocation tool:shell.exec success"),
		).toHaveCount(0);
		await waitForStablePaint(page);
		await page.locator(".main-panel").screenshot({
			path: join(EVIDENCE_DIR, "screenshots", "storage-flowrun-log.png"),
		});
		await writeDomSnapshot(page, "storage-flowrun-log.html");
	} finally {
		try {
			await captureE2eBrowserCoverage(page);
		} finally {
			await drainRoutes(page);
			await page.close();
			await runtime.close();
		}
	}
});

test("renders a Java HTTP server conversation history from storage", async ({
	page,
}) => {
	const runtime = await startStorageBackedWebUi();
	try {
		await page.goto(`${runtime.baseUrl}/ui?session=${STORAGE_SESSION_ID}`);
		const historyRows = page.locator(
			".conversation-turn:not(.flow-run-result-turn) .message-bubble p",
		);
		await expect(historyRows).toHaveText([
			"Storage-backed request accepted: build a small Java HTTP server with /hello and /health routes.",
			"I will keep it dependency-free and use com.sun.net.httpserver.HttpServer so it can run with plain javac/java.",
			"Created src/main/java/example/Main.java with /hello returning text and /health returning a basic status response.",
			"Add JSON for /health and include the exact commands to compile and run it.",
			'Updated /health to return {"status":"ok"}; compile with javac src/main/java/example/Main.java and run with java -cp src/main/java example.Main.',
			"Verified the history: request, implementation plan, file creation result, follow-up change, and final run instructions are all visible.",
		]);
		await expect(
			page.getByText("Created src/main/java/example/Main.java", {
				exact: false,
			}),
		).toBeVisible();
		await waitForStablePaint(page);
		await page.locator(".main-panel").screenshot({
			path: join(EVIDENCE_DIR, "screenshots", "java-http-server-history.png"),
		});
		await writeDomSnapshot(page, "java-http-server-history.html");
	} finally {
		try {
			await captureE2eBrowserCoverage(page);
		} finally {
			await drainRoutes(page);
			await page.close();
			await runtime.close();
		}
	}
});
