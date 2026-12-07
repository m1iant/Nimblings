import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import { assertScenarioJsonTreeLeaves } from "../../../support/e2e/scenarioCurrentPresentation.support";
import { JsonTreeView } from "../../../../webUI/components/jsonTreeView";
import type { ElementTreeNodeDTO } from "../../../../server";
import { baseUrl, EVIDENCE_DIR, fixtureState, GRAPH_NAME, AI_NODE_PAGE, AI_NODE_TAB, openAINodeHarness, publishTargetUpdated, publishCaptainConversationUpdated, registerWebUiHarnessLifecycle, resetInteractionFixtureState, SESSION_ID, FLOW_RUN_ID, AI_NODE_RUN_ID, AI_TURN_ID, AGENT_CONVERSATION_ID, GRAPH_ID, GRAPH_VERSION_ID } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();

test("Scenario JSON leaves include null and empty markers while retaining literal strings", async ({ page }) => {
	const value = { implementation_receipt: null, empty: "", literal_null: "null", literal_empty: "(empty)", ok: false, count: 0 };
	await page.setContent(renderToStaticMarkup(createElement(JsonTreeView, { value })));
	const tree = page.locator(".json-tree");
	await assertScenarioJsonTreeLeaves(tree, value);
	await tree.locator('[data-value-marker="null"]').evaluate(element => { element.textContent = "wrong null value"; });
	await expect(assertScenarioJsonTreeLeaves(tree, value)).rejects.toThrow();
});

test("compact headers retain task/model details, independent tabs, focus and narrow overflow", async ({ page }) => {
	resetInteractionFixtureState();
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	// The page has no title line: the tab names it, and its status and Details sit in the top bar.
	const header = page.locator(".top-bar .conversation-header");
	await expect(page.locator(`${AI_NODE_PAGE} h2.conversation-title`)).toHaveCount(1);
	await expect(header.locator(".conversation-header-details")).toBeHidden();
	// Run/Attempt and the initial task moved to the Graph Inspector; the header stays one compact line.
	await expect(header.locator(".conversation-header-qualifier")).toHaveCount(0);
	expect((await header.boundingBox())!.height).toBeLessThanOrEqual(32);
	await header.getByRole("button", { name: "Details" }).click();
	await expect(header.locator(".conversation-header-details")).toBeVisible();
	// Who the agent is stays one click away (the fixture's AINode agent is a Nimbling without a model selection).
	await expect(header.locator(".conversation-header-details")).toContainText("Nimbling");
	await header.getByRole("button", { name: "Details" }).click();
	await expect(header.locator(".conversation-header-details")).toBeHidden();
	for (const width of [1440, 720, 390]) {
		await page.setViewportSize({ width, height: 900 });
		const collapse = page.getByRole("button", { name: "Collapse navigation", exact: true });
		if (width < 720 && await collapse.isVisible()) await collapse.click();
		await expect(header.getByRole("button", { name: "Details" })).toBeInViewport();
		expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
		await expect(page.locator(`${AI_NODE_TAB} [role="tab"]`)).toBeInViewport();
		await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `presentation-upper-${width}.png`) });
	}
	const active = page.locator(`${AI_NODE_TAB} [role="tab"]`);
	await active.click();
	await active.press("ArrowLeft");
	await expect(page.locator('.tab-kind-graph [role="tab"]')).toBeFocused();
	await expect(page.getByTestId("graph-canvas")).toBeVisible();
	expect(fixtureState.commandInvocations).toHaveLength(0);
});

test("running halo pulses and broadens at low zoom without covering guard or selection targets", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.flowStatus = "running";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	const running = page.locator('.graph-node[data-running="true"]').first();
	await expect(page.locator(".react-flow__controls")).toHaveCount(0);
	const halo = running.locator(".graph-running-halo");
	await expect(halo).toHaveCount(1);
	await expect(halo).toHaveCSS("pointer-events", "none");
	await expect(halo).toHaveCSS("animation-name", "graph-running-halo");
	const before = await running.evaluate(node => parseFloat(getComputedStyle(node).getPropertyValue("--running-halo-spread")));
	for (let i = 0; i < 6; i++) await page.getByRole("button", { name: "Zoom out", exact: true }).click();
	await expect.poll(() => running.evaluate(node => parseFloat(getComputedStyle(node).getPropertyValue("--running-halo-spread")))).toBeGreaterThan(before);
	await expect.poll(() => running.evaluate(node => getComputedStyle(node).getPropertyValue("--running-halo-fill").trim())).toBe(".26");
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "presentation-halo-overview.png") });
	await running.click();
	await expect(running).toHaveClass(/selected/);
	const opacity = await halo.evaluate(node => getComputedStyle(node).opacity);
	await expect.poll(() => halo.evaluate(node => getComputedStyle(node).opacity)).not.toBe(opacity);
});

test("Tab attention acknowledges view, re-arms changes, keeps behavioral colors and hides gray markers", async ({ page }) => {
	resetInteractionFixtureState();
	let status = "running";
	let turn = "attention-turn-1";
	await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async route => {
		const response = await route.fetch(); const body = await response.json();
		const captainNode = body.nodes.find((node: ElementTreeNodeDTO) => node.kind === "captain_agent");
		captainNode.status = status;
		captainNode.related_refs = [{ kind: "conversation_turn", session_id: SESSION_ID, conversation_id: "conversation_captain", turn_id: turn }];
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	const captainItem = page.locator(".tab-kind-captain");
	await expect(captainItem.locator(".status-marker")).toHaveClass(/tone-success.*is-animated/);
	await expect(captainItem).not.toHaveAttribute("data-attention", "true");
	// Waiting on a tool is the work's own progress: still green, nothing to attend to.
	status = "waiting_tool"; publishTargetUpdated();
	await expect(captainItem.locator(".status-marker")).toHaveAttribute("data-status", "running");
	await expect(captainItem.locator(".status-marker")).toHaveClass(/tone-success.*is-animated/);
	await expect(captainItem).not.toHaveAttribute("data-attention", "true");
	// Captain waiting for an Agent it spawned keeps the yellow spinner.
	status = "waiting_agent"; publishTargetUpdated();
	await expect(captainItem.locator(".status-marker")).toHaveAttribute("data-status", "waiting_agent");
	await expect(captainItem).toHaveAttribute("data-attention", "true");
	await expect(captainItem.locator(".status-marker")).toHaveClass(/tone-warning.*is-animated/);
	await captainItem.getByRole("tab").click();
	await expect(captainItem).not.toHaveAttribute("data-attention", "true");
	await page.locator('.tab-kind-graph [role="tab"]').click();
	// Waiting for the user asks for attention.
	status = "waiting_input"; publishTargetUpdated();
	await expect(captainItem).toHaveAttribute("data-attention", "true");
	await expect(captainItem.locator(".status-marker")).toHaveClass(/tone-warning.*is-animated/);
	await captainItem.getByRole("tab").click();
	await expect(captainItem).not.toHaveAttribute("data-attention", "true");
	await expect(captainItem.locator(".status-marker")).toHaveClass(/tone-warning/);
	await page.locator('.tab-kind-graph [role="tab"]').click();
	status = "failed"; publishTargetUpdated();
	await expect(captainItem).toHaveAttribute("data-attention", "true");
	await captainItem.getByRole("tab").click();
	await expect(captainItem).not.toHaveAttribute("data-attention", "true");
	await expect(captainItem.locator(".status-marker")).toHaveClass(/tone-danger/);
	await page.locator('.tab-kind-graph [role="tab"]').click();
	turn = "attention-turn-2"; status = "completed"; publishTargetUpdated();
	await expect(captainItem.locator(".status-marker")).toHaveClass(/tone-success/);
	await expect(captainItem).toHaveAttribute("data-attention", "true");
	await captainItem.getByRole("tab").click();
	await expect(captainItem.locator(".status-marker")).toHaveCount(0);
	await expect(page.locator(".status-marker.tone-neutral")).toHaveCount(0);
	expect(fixtureState.commandInvocations).toHaveLength(0);
});

test("exact AINode waits and new Turns re-arm attention without borrowing another visit", async ({ page }) => {
	resetInteractionFixtureState(); fixtureState.flowStatus = "running";
	let state = "running";
	let turnId = AI_TURN_ID;
	let terminal = false;
	const room = () => ({ state: "waiting_reply", graph_id: GRAPH_ID, graph_version_id: GRAPH_VERSION_ID, graph_node_id: "plan_graph", node_run_id: AI_NODE_RUN_ID, flow_run_id: FLOW_RUN_ID, node_label: "Plan graph" });
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch(); const body = await response.json();
		const node = body.nodes.find((node: { node_run_id: string }) => node.node_run_id === AI_NODE_RUN_ID);
		node.status = terminal ? "succeeded" : "running"; node.ai_node_runtime.turn_id = turnId;
		body.presentation.blocked_ai_nodes = state === "waiting_input" ? [{ ...room(), reason: "waiting_reply", conversation_id: AGENT_CONVERSATION_ID, since: "2026-10-23T00:00:00Z" }] : [];
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/conversations/${AGENT_CONVERSATION_ID}*`, async route => {
		const response = await route.fetch(); const body = await response.json();
		body.room = state === "waiting_input" ? room() : undefined;
		body.recent_turns = body.recent_turns.map((turn: { turn_id: string }) => ({ ...turn, turn_id: turnId, node_run_id: AI_NODE_RUN_ID, status: state === "waiting_input" ? "completed" : state }));
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`); await openAINodeHarness(page);
	const tab = page.locator(AI_NODE_TAB);
	await page.locator('.tab-kind-graph [role="tab"]').click();
	state = "waiting_input"; publishTargetUpdated(); publishCaptainConversationUpdated(AGENT_CONVERSATION_ID);
	await expect(tab.locator(".status-marker")).toHaveAttribute("data-status", "waiting_input");
	await expect(tab).toHaveAttribute("data-attention", "true");
	await tab.getByRole("tab").click();
	await expect(tab).not.toHaveAttribute("data-attention", "true");
	await expect(page.locator(".top-bar .conversation-header-status")).toContainText("Waiting for your reply");
	await page.locator('.tab-kind-graph [role="tab"]').click();
	turnId = "new-turn-same-visit"; publishTargetUpdated(); publishCaptainConversationUpdated(AGENT_CONVERSATION_ID);
	await expect(tab).toHaveAttribute("data-attention", "true");
	await tab.getByRole("tab").click();
	await expect(tab).not.toHaveAttribute("data-attention", "true");
	await page.locator('.tab-kind-graph [role="tab"]').click();
	state = "waiting_agent"; publishTargetUpdated(); publishCaptainConversationUpdated(AGENT_CONVERSATION_ID);
	// A spawned Agent is the node's own work: the tab shows it running, in green.
	await expect(tab.locator(".status-marker")).toHaveAttribute("data-status", "running");
	await expect(tab.locator(".status-marker")).toHaveClass(/tone-success.*is-animated/);
	await expect(tab).not.toContainText(/Waiting (for )?(an )?(tool|agent)/i);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "presentation-ainode-attention.png") });
	terminal = true; publishTargetUpdated();
	await expect(tab.locator(".status-marker")).toHaveAttribute("data-status", "succeeded");
	await tab.getByRole("tab").click();
	await expect(tab.locator(".status-marker")).toHaveCount(0);
	expect(fixtureState.commandInvocations).toHaveLength(0);
});
