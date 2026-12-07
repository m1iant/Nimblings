import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { ElementTreeNodeDTO } from "../../../../server";
import {
	baseUrl, FLOW_RUN_ID, GRAPH_ID, publishFlowTimelineUpdated, registerWebUiHarnessLifecycle, resetInteractionFixtureState, ROOT_ELEMENT_ID, SESSION_ID,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { testTime } from "../../../support/common/testTime";

registerWebUiHarnessLifecycle();

const SCREENSHOTS = process.env.CANVAS_STATUS_SCREENSHOTS;

type DTONode = { graph_node_id: string; node_kind: string; label: string; runtime?: Record<string, unknown> };
type DTOEdge = { edge_id: string; from_node_id: string; to_node_id: string; kind: string };

/** Rewrites the FlowRun page DTO the real client reads from the isolated AppServer. */
async function patchFlowRun(page: Page, patch: (body: { graph: { nodes: DTONode[]; edges: DTOEdge[]; join_arrivals?: unknown[] }; nodes: Record<string, unknown>[]; presentation: Record<string, unknown> & { visits: Record<string, unknown>[] }; flow_status: string; terminal_at?: string }) => void) {
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch();
		const body = await response.json();
		patch(body);
		await route.fulfill({ response, json: body });
	});
}

async function openGraph(page: Page) {
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await expect(page.locator(".react-flow__node").first()).toBeVisible();
	await expect(page.locator(".graph-node-visit").filter({hasText:/^#1$/})).toHaveCount(0);
}

test("a node waiting for the user glows yellow while working nodes glow green, and tool calls and spawned Agents read as running", async ({ page }) => {
	resetInteractionFixtureState();
	let ids: string[] = [];
	await patchFlowRun(page, body => {
		const work = body.graph.nodes.filter(node => !["StartNode", "EndNode"].includes(node.node_kind));
		ids = [work[0]!.graph_node_id, work[1]!.graph_node_id, work[2]!.graph_node_id];
		for (const node of body.graph.nodes) if (node.runtime) node.runtime = { ...node.runtime, current: false };
		// One node calls a tool (internally waiting_tool), the other waits for the user's reply.
		work[0]!.runtime = { ...work[0]!.runtime, execution_state: "ran", status: "waiting_tool", current: true };
		work[1]!.runtime = { ...work[1]!.runtime, execution_state: "ran", status: "running", current: true, needs_user_input: true };
		// Waiting on a spawned Agent is the node's own work too.
		work[2]!.runtime = { ...work[2]!.runtime, execution_state: "ran", status: "waiting_agent", current: true };
		body.flow_status = "running";
		body.terminal_at = undefined;
	});
	await page.setViewportSize({ width: 1300, height: 860 });
	await openGraph(page);
	const working = page.locator(`.react-flow__node[data-id="${ids[0]}"] .graph-node`);
	const waiting = page.locator(`.react-flow__node[data-id="${ids[1]}"] .graph-node`);
	await expect(working).toHaveAttribute("data-running", "true");
	await expect(working).toHaveAttribute("data-runtime-status", "running");
	await expect(working.locator(".graph-node-running-label")).toHaveText("Running");
	await expect(working.locator(".graph-running-halo")).toHaveAttribute("data-tone", "running");
	const agentWait = page.locator(`.react-flow__node[data-id="${ids[2]}"] .graph-node`);
	await expect(agentWait).toHaveAttribute("data-running", "true");
	await expect(agentWait).toHaveAttribute("data-runtime-status", "running");
	await expect(agentWait.locator(".graph-running-halo")).toHaveAttribute("data-tone", "running");
	await expect(page.locator("[data-testid='graph-canvas']")).not.toContainText(/Waiting (for )?(a |an )?(tool|agent)/i);
	await expect(waiting).toHaveAttribute("data-needs-user", "true");
	await expect(waiting).not.toHaveAttribute("data-running", "true");
	// Exactly one halo per node: yellow wins over green.
	await expect(waiting.locator(".graph-running-halo")).toHaveCount(1);
	await expect(waiting.locator(".graph-running-halo")).toHaveAttribute("data-tone", "input");
	await expect(waiting.locator(".graph-node-needs-user-label")).toContainText("Waiting for you");
	const glow = await waiting.locator(".graph-running-halo").evaluate(node => getComputedStyle(node).boxShadow);
	const [red, green, blue] = glow.match(/\d+/g)!.map(Number) as [number, number, number];
	expect(red).toBeGreaterThan(blue + 100);
	expect(green).toBeGreaterThan(blue + 60);
	const [r2, g2, b2] = (await working.locator(".graph-running-halo").evaluate(node => getComputedStyle(node).boxShadow)).match(/\d+/g)!.map(Number) as [number, number, number];
	expect(g2).toBeGreaterThan(r2 + 60);
	expect(g2).toBeGreaterThan(b2);
	if (SCREENSHOTS) await page.locator("[data-testid='graph-canvas']").screenshot({ path: `${SCREENSHOTS}/glow.png` });
});

test("while one parallel branch waits for the user, a branch waiting on its spawned Agent keeps glowing green", async ({ page }) => {
	resetInteractionFixtureState();
	let ids: string[] = [];
	await patchFlowRun(page, body => {
		const work = body.graph.nodes.filter(node => !["StartNode", "EndNode"].includes(node.node_kind));
		ids = [work[0]!.graph_node_id, work[1]!.graph_node_id];
		for (const node of body.graph.nodes) if (node.runtime) node.runtime = { ...node.runtime, current: false };
		work[0]!.runtime = { ...work[0]!.runtime, execution_state: "ran", status: "waiting_input", current: true, started: true, needs_user_input: true };
		work[1]!.runtime = { ...work[1]!.runtime, execution_state: "ran", status: "waiting_agent", current: true, started: true };
		// No node is running or ready, so the Flow summarises as waiting for the user.
		body.flow_status = "waiting_input";
		body.terminal_at = undefined;
	});
	await page.setViewportSize({ width: 1300, height: 860 });
	await openGraph(page);
	const asking = page.locator(`.react-flow__node[data-id="${ids[0]}"] .graph-node`);
	const working = page.locator(`.react-flow__node[data-id="${ids[1]}"] .graph-node`);
	await expect(asking.locator(".graph-running-halo")).toHaveAttribute("data-tone", "input");
	await expect(working).toHaveAttribute("data-running", "true");
	await expect(working.locator(".graph-running-halo")).toHaveAttribute("data-tone", "running");
	await expect(working.locator(".graph-node-running-label")).toHaveText("Running");
});

test("a started node stays running through its internal steps: one green halo, the same element, until it ends", async ({ page }) => {
	resetInteractionFixtureState();
	let id = "";
	let status = "running";
	let reads = 0;
	await patchFlowRun(page, body => {
		reads += 1;
		const work = body.graph.nodes.find(node => !["StartNode", "EndNode"].includes(node.node_kind))!;
		id = work.graph_node_id;
		for (const node of body.graph.nodes) if (node.runtime) node.runtime = { ...node.runtime, current: false };
		const ended = status === "succeeded";
		work.runtime = { ...work.runtime, execution_state: ended ? "completed" : "ran", status, current: !ended, started: true,
			...(status === "waiting_input" ? { needs_user_input: true } : {}) };
		if (status !== "waiting_input") delete work.runtime.needs_user_input;
		// The FlowRun waits with its node: a tool call or a spawned Agent leaves the Flow at `waiting_tool` / `waiting_agent`.
		body.flow_status = ended ? "succeeded" : ["waiting_agent", "waiting_tool", "waiting_input"].includes(status) ? status : "running";
		if (!ended) body.terminal_at = undefined;
	});
	await page.setViewportSize({ width: 1300, height: 860 });
	await openGraph(page);
	const node = page.locator(`.react-flow__node[data-id="${id}"] .graph-node`);
	const halo = node.locator(".graph-running-halo");
	await expect(halo).toHaveAttribute("data-tone", "running");
	// Tag the halo element: a rebuilt element would lose the tag and restart its animation.
	await halo.evaluate(element => { element.setAttribute("data-probe", "kept"); });
	const step = async (next: string) => {
		const before = reads;
		status = next;
		publishFlowTimelineUpdated();
		await expect.poll(() => reads).toBeGreaterThan(before);
	};
	// The real order: each wait ends through `ready` before `running` again.
	for (const next of ["waiting_agent", "ready", "running", "waiting_tool", "ready", "running"]) {
		await step(next);
		await expect(node).toHaveAttribute("data-runtime-status", "running");
		await expect(node).toHaveAttribute("data-running", "true");
		await expect(node.locator(".graph-running-halo[data-probe='kept']")).toHaveCount(1);
		await expect(node.locator(".graph-node-running-label")).toHaveText("Running");
		// The Run's own label stays a green "running" while the AINode waits on its Agent.
		const chip = page.locator(".graph-runtime-strip .state-chip");
		await expect(chip).toHaveText("running");
		await expect(chip).toHaveClass(/\bis-running\b/);
	}
	// Waiting for the user is the one stretch that turns yellow.
	await step("waiting_input");
	await expect(node).toHaveAttribute("data-needs-user", "true");
	await expect(halo).toHaveAttribute("data-tone", "input");
	await step("ready");
	await expect(node).toHaveAttribute("data-running", "true");
	await expect(halo).toHaveAttribute("data-tone", "running");
	await step("succeeded");
	await expect(node).not.toHaveAttribute("data-running", "true");
	await expect(halo).toHaveCount(0);
});

test("a branch that reached its join shows a stopped dot before the arrow, green or red, until the join starts", async ({ page }) => {
	resetInteractionFixtureState();
	let target: DTOEdge[] = [];
	let joinStarted = false;
	await patchFlowRun(page, body => {
		target = body.graph.edges.filter(edge => edge.from_node_id !== edge.to_node_id).slice(0, 2);
		// The AppServer stops listing arrivals once the join has started.
		body.graph.join_arrivals = joinStarted ? [] : [
			{ edge_id: target[0]!.edge_id, join_node_id: target[0]!.to_node_id, outcome: "succeeded" },
			{ edge_id: target[1]!.edge_id, join_node_id: target[1]!.to_node_id, outcome: "failed" },
		];
	});
	await page.setViewportSize({ width: 1300, height: 860 });
	await openGraph(page);
	const marks = page.locator("[data-testid='graph-join-arrival']");
	await expect(marks).toHaveCount(2);
	const ok = page.locator("[data-testid='graph-join-arrival'][data-outcome='succeeded']");
	const failed = page.locator("[data-testid='graph-join-arrival'][data-outcome='failed']");
	await expect(ok.locator(".graph-join-arrival-bar")).toHaveCount(1);
	await expect(ok.locator("circle")).toHaveAttribute("r", "6");
	expect(await ok.locator("circle").evaluate(node => getComputedStyle(node).fill)).toBe("rgb(21, 128, 61)");
	expect(await failed.locator("circle").evaluate(node => getComputedStyle(node).fill)).toBe("rgb(220, 38, 38)");
	await expect(ok.locator("title")).toContainText("waits for the other branches");
	// The dot sits on the edge just before its arrow: closer to the target node than to the source.
	const geometry = await page.evaluate(([edgeId, from, to]) => {
		const dot = document.querySelector(`.react-flow__edge[data-id="${edgeId}"] .graph-join-arrival-dot`)!.getBoundingClientRect();
		const box = (id: string) => document.querySelector(`.react-flow__node[data-id="${id}"]`)!.getBoundingClientRect();
		const centre = (rect: DOMRect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
		const d = centre(dot), source = centre(box(from)), sink = centre(box(to));
		return { toTarget: Math.hypot(d.x - sink.x, d.y - sink.y), toSource: Math.hypot(d.x - source.x, d.y - source.y) };
	}, [target[0]!.edge_id, target[0]!.from_node_id, target[0]!.to_node_id] as const);
	expect(geometry.toTarget).toBeLessThan(geometry.toSource);
	if (SCREENSHOTS) await page.locator("[data-testid='graph-canvas']").screenshot({ path: `${SCREENSHOTS}/arrival-waiting.png` });
	joinStarted = true;
	await page.reload();
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await expect(page.locator(".react-flow__node").first()).toBeVisible();
	await expect(page.locator("[data-testid='graph-join-arrival']")).toHaveCount(0);
});

test("the playback node caption sits in its own line above the canvas and never moves the playback buttons", async ({ page }) => {
	resetInteractionFixtureState();
	const names = ["A", "Long node name: wait for all candidate results before final approval", "An extremely long node name ".repeat(12).trim()];
	await patchFlowRun(page, body => {
		type E = DTOEdge;
		const start = body.graph.nodes.find(node => node.node_kind === "StartNode")!;
		const path = [start.graph_node_id];
		while (path.length < 4) {
			const next = (body.graph.edges as E[]).find(edge => edge.from_node_id === path.at(-1) && !path.includes(edge.to_node_id));
			if (!next) break;
			path.push(next.to_node_id);
		}
		path.slice(1).forEach((id, index) => { body.graph.nodes.find(node => node.graph_node_id === id)!.label = names[index % names.length]!; });
		const runTemplate = body.nodes[0]!;
		const visitTemplate = body.presentation.visits[0]!;
		const at = (second: number) => new Date(Date.UTC(2026, 9, 25, 0, 0, second)).toISOString();
		const runs = path.map((id, index) => ({ ...runTemplate, node_run_id: `title-run-${id}`, graph_node_id: id, attempt: 1, status: "succeeded",
			created_at: at(index * 10), started_at: at(index * 10), terminal_at: at(index * 10 + 5), selected_edge_id: undefined, ready_event_seq: index + 1 }));
		body.nodes = runs;
		body.presentation.visits = runs.slice(1).map(nodeRun => ({ ...visitTemplate, visit_id: `title-${nodeRun.graph_node_id}`, graph_node_id: nodeRun.graph_node_id, visit_no: 1,
			status: nodeRun.status, started_at: nodeRun.started_at, ended_at: nodeRun.terminal_at, attempts: [{ ...(visitTemplate.attempts as object[])[0], ...nodeRun }] }));
		body.flow_status = "succeeded";
		body.terminal_at = at(60);
	});
	for (const width of [1300, 760]) {
		await page.setViewportSize({ width, height: 860 });
		await openGraph(page);
		await page.getByRole("button", { name: "Playback", exact: true }).click();
		await page.getByRole("button", { name: "Pause playback" }).click();
		const next = page.getByRole("button", { name: "Next step" });
		const caption = page.locator(".graphPlaybackCaption");
		const canvas = page.locator("[data-testid='graph-canvas']");
		const positions = new Set<string>();
		const captions: string[] = [];
		for (let step = 0; step < 6; step++) {
			const box = (await next.boundingBox())!;
			positions.add(`${Math.round(box.x)},${Math.round(box.y)}`);
			const pause = (await page.getByRole("button", { name: "Resume playback" }).boundingBox())!;
			positions.add(`play:${Math.round(pause.x)},${Math.round(pause.y)}`);
			captions.push(await caption.innerText());
			// One line, inside the canvas, with the full text in its tooltip.
			const line = await caption.evaluate(node => ({ height: node.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(node).lineHeight) || 18, title: node.getAttribute("title"), text: node.textContent }));
			expect(line.height).toBeLessThan(line.lineHeight * 1.6);
			expect(line.title).toBe(line.text);
			const [c, t] = [(await canvas.boundingBox())!, (await caption.boundingBox())!];
			expect(t.y).toBeGreaterThanOrEqual(c.y - 1);
			expect(t.y + t.height).toBeLessThan(c.y + 40);
			if (await next.isDisabled()) break;
			await next.click();
		}
		// Short, long Chinese and very long captions came by; the buttons did not move.
		expect(captions.some(text => text.includes(names[2]!.slice(0, 20)))).toBe(true);
		expect(positions.size).toBe(2);
		// The finder moved below the caption line, nothing scrolls sideways.
		const finder = (await page.locator(".graph-finder").boundingBox())!;
		const titleBox = (await page.locator(".graphPlaybackTitle").boundingBox())!;
		expect(finder.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height - 1);
		expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
		if (SCREENSHOTS) await canvas.screenshot({ path: `${SCREENSHOTS}/playback-title-${width}.png` });
		await page.getByRole("button", { name: "Exit playback" }).click();
	}
});

test("a status marker shows its own tooltip quickly, once, without a native title, and inside the window", async ({ page }) => {
	resetInteractionFixtureState();
	await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async route => {
		const response = await route.fetch(); const body = await response.json();
		body.nodes.find((node: ElementTreeNodeDTO) => node.kind === "captain_agent").status = "failed";
		await route.fulfill({ response, json: body });
	});
	await page.setViewportSize({ width: 1300, height: 860 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const marker = page.locator(`[data-tree-item-id="${ROOT_ELEMENT_ID}"] .tree-status-marker`);
	await expect(marker).toHaveAttribute("aria-label", "Failed");
	expect(await marker.getAttribute("title")).toBeNull();
	const tooltip = page.locator("[data-testid='status-marker-tooltip']");
	await expect(tooltip).toHaveCount(0);
	// Measured in the page, from the pointer entering the marker to the tooltip appearing, so the
	// test's own round trips do not count.
	await marker.evaluate(element => {
		const timing = window as unknown as { tipEnter?: number; tipShown?: number };
		element.addEventListener("pointerenter", () => { timing.tipEnter = performance.now(); }, { once: true });
		new MutationObserver((_, observer) => {
			if (!document.querySelector("[data-testid='status-marker-tooltip']")) return;
			timing.tipShown = performance.now();
			observer.disconnect();
		}).observe(document.body, { childList: true, subtree: true });
	});
	await marker.hover();
	await expect(tooltip).toBeVisible({ timeout: testTime(1000) });
	const shownAfter = await page.evaluate(() => {
		const timing = window as unknown as { tipEnter?: number; tipShown?: number };
		return (timing.tipShown ?? Infinity) - (timing.tipEnter ?? 0);
	});
	expect(shownAfter).toBeGreaterThanOrEqual(140);
	expect(shownAfter).toBeLessThan(400);
	await expect(tooltip).toHaveText("Failed");
	await expect(tooltip).toHaveCount(1);
	const box = (await tooltip.boundingBox())!;
	const view = page.viewportSize()!;
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(view.width);
	if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/tooltip.png`, clip: { x: Math.max(0, box.x - 160), y: Math.max(0, box.y - 60), width: 360, height: 120 } });
	await page.mouse.move(view.width / 2, view.height - 5);
	await expect(tooltip).toHaveCount(0);
});
