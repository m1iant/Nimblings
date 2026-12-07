import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { expect, type Locator } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import {
	baseUrl, EVIDENCE_DIR, fixtureState, FLOW_RUN_ID, GRAPH_ID,
	GRAPH_NAME, SESSION_ID, publishFlowTimelineUpdated,
	registerWebUiHarnessLifecycle,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { testTime } from "../../../support/common/testTime";

registerWebUiHarnessLifecycle();

for (const theme of ["classic", "notebook"]) {
	test(`concise timeline keeps user-selected details visible without Follow scrolling (${theme})`, async ({ page }) => {
		fixtureState.progressExtraVisitCount = 30;
		await page.setViewportSize({ width: 1200, height: 900 });
		await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
		await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
			const response = await route.fetch(), flowRun = await response.json();
			const template = flowRun.presentation.visits[0], node = flowRun.graph.nodes.find((node: { graph_node_id: string }) => node.graph_node_id === template.graph_node_id);
			for (let n = 0; n < 20; n++) {
				const id = `visible_step_${n}`;
				flowRun.graph.nodes.push({ ...node, graph_node_id: id, label: `Extra step ${n}` });
				flowRun.presentation.visits.push({ ...template, graph_node_id: id, visit_id: id, label: `Extra step ${n}`, attempts: [{ ...template.attempts[0], graph_node_id: id, node_run_id: id }] });
			}
			await route.fulfill({ response, json: flowRun });
		});
		await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
		await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
		const body = page.locator(".flow-chart-body"), detail = page.locator(".flow-step-detail");
		expect((await body.boundingBox())!.height).toBeLessThanOrEqual(405);
		const help = page.getByRole("button", { name: "Timeline help", exact: true });
		await expect(help).toBeVisible();
		await help.focus();
		await expect(page.getByRole("tooltip")).toContainText("[ ] step in time order");
		await help.blur();
		await help.hover();
		await expect(page.getByRole("tooltip")).toContainText("Ctrl/⌘ + wheel zooms");
		await page.mouse.move(0, 0);
		await expect(page.getByRole("tooltip")).toBeHidden();
		await page.locator(".flow-chart-seg").first().click();
		await expect(detail).not.toHaveClass(/empty/);
		const visible = async () => {
			const box = await detail.boundingBox();
			expect(box!.y).toBeGreaterThanOrEqual(0);
			expect(box!.y + box!.height).toBeLessThanOrEqual(901); // Fractional layout rounds scrollTop to a CSS pixel.
		};
		await expect(async () => { await visible(); }).toPass({ timeout: testTime(5000) });
		const chart = page.locator(".flow-chart-frame");
		await chart.focus();
		await chart.press("End");
		await expect(detail).not.toHaveClass(/empty/);
		await expect(async () => { await visible(); }).toPass({ timeout: testTime(5000) });
		const follow = page.getByRole("button", { name: "Follow", exact: true });
		await follow.click();
		const surface = page.locator(".content-surface");
		await surface.evaluate(element => { element.scrollTop = 0; });
		const top = await settledScrollTop(surface);
		await publishFlowTimelineUpdated();
		expect(await settledScrollTop(surface)).toBe(top);
		await expect(page.locator(".flow-current-variables .variable-value-preview").first()).toBeAttached();
		for (const pre of await page.locator(".flow-current-variables .variable-value-preview").all()) {
			const style = await pre.evaluate(element => ({ border: getComputedStyle(element).borderWidth, background: getComputedStyle(element).backgroundColor, font: getComputedStyle(element).fontFamily }));
			expect(style.border).toBe("0px");
			expect(style.background).toBe("rgba(0, 0, 0, 0)");
			expect(style.font).toMatch(/mono/i);
		}
	});

	test(`concise Graph toolbar keeps labels and More keyboard focus (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 1200, height: 900 });
		await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
		await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
			const response = await route.fetch(), flowRun = await response.json();
			for (const run of flowRun.nodes) run.started_at = run.created_at;
			await route.fulfill({ response, json: flowRun });
		});
		await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
		await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
		await expect(page.locator(".react-flow__controls")).toHaveCount(0);
		const toolbar = page.locator(".graphViewActions");
		for (const label of ["Zoom out", "Zoom in", "Fit all", "Follow running nodes", "Playback", "More"]) await expect(toolbar.getByRole("button", { name: label, exact: true })).toBeVisible();
		for (const label of ["Follow", "Playback"]) await expect(toolbar.getByRole("button", { name: label === "Follow" ? "Follow running nodes" : label })).toContainText(label);
		const more = toolbar.getByRole("button", { name: "More", exact: true });
		await more.focus();
		await more.press("ArrowDown");
		const reset = page.getByRole("menuitem", { name: "Reset layout" }), exp = page.getByRole("menuitem", { name: "Export SVG" });
		await expect(reset).toBeFocused();
		await reset.press("ArrowDown"); await expect(exp).toBeFocused();
		await exp.press("Home"); await expect(reset).toBeFocused();
		await reset.press("End"); await expect(exp).toBeFocused();
		await exp.press("Escape"); await expect(more).toBeFocused();
		await expect(page.getByRole("menu")).toBeHidden();
		await more.press("ArrowUp"); await expect(exp).toBeFocused();
		await exp.press("ArrowDown"); await expect(reset).toBeFocused();
		await reset.press("Enter"); await expect(more).toBeFocused();
		await expect(page.getByRole("menu")).toBeHidden();
		await more.click(); await expect(page.getByRole("menu")).toBeVisible();
		await more.click(); await expect(page.getByRole("menu")).toBeHidden();
		// A failed download keeps its original error visible after the menu closes.
		await page.evaluate(() => { URL.createObjectURL = () => { throw new Error("SVG download unavailable"); }; });
		await more.click(); await exp.click();
		await expect(page.getByRole("alert")).toContainText("Export failed: SVG download unavailable");
		await expect(more).toBeFocused();
	});
}

for (const theme of ["classic", "notebook"]) test(`step details name the paused parallel step (${theme})`, async ({ page }) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch(), body = await response.json();
		const template = body.presentation.visits.find((visit: { node_kind: string }) => visit.node_kind === "AINode");
		const graphNode = body.graph.nodes.find((node: { graph_node_id: string }) => node.graph_node_id === template.graph_node_id);
		body.graph.nodes.push({ ...graphNode, graph_node_id: "paused-A", label: "A" });
		const started = new Date(Date.now() - 60_000).toISOString();
		const paused = structuredClone(template), selected = structuredClone(template);
		Object.assign(paused, { visit_id: "parallel-A", graph_node_id: "paused-A", label: "A", status: "paused", started_at: started });
		Object.assign(selected, { visit_id: "selected-B", label: "B", status: "waiting_input", started_at: started });
		for (const [visit, status, symbol] of [[paused, "paused", "running"], [selected, "waiting_input", "waiting"]] as const) {
			visit.attempts = [{ ...visit.attempts[0], node_run_id: visit.visit_id, graph_node_id: visit.graph_node_id, status, symbol, started_at: started, created_at: started, lifecycle: [] }];
			delete visit.attempts[0].terminal_at;
		}
		body.presentation.visits = [paused, selected]; body.presentation.outputs = [];
		body.flow_status = "paused"; body.started_at = started; delete body.terminal_at;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	await page.locator('.flow-chart-seg[data-visit-id="selected-B"]').click();
	const detail = page.locator(".flow-step-detail"), also = detail.locator(".flow-step-also");
	await expect(detail).toHaveAttribute("data-visit-id", "selected-B");
	await expect(also.getByRole("button", { name: "A · Paused", exact: true })).toBeVisible();
	await expect(also).not.toContainText("Also running");
	await page.screenshot({ path: join(EVIDENCE_DIR, `parallel-paused-${theme}.png`) });
});

function settledScrollTop(surface: Locator) {
	return surface.evaluate(element => new Promise<number>(resolve => {
		let top = element.scrollTop, stable = 0;
		const measure = () => {
			stable = Math.abs(top - element.scrollTop) < 0.5 ? stable + 1 : 0;
			top = element.scrollTop;
			if (stable >= 4) resolve(top);
			else requestAnimationFrame(measure);
		};
		requestAnimationFrame(measure);
	}));
}

test("compact Graph controls locate exact concurrent nodes and preserve viewport through disclosure", async ({ page }) => {
	// The real client reads the isolated AppServer; augment its DTO for simultaneous/long Current coverage.
	const longName = "Wait for the final installation approval and all candidate results".repeat(6);
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch();
		const body = await response.json();
		const ai = body.graph.nodes.find((node: { graph_node_id: string }) => node.graph_node_id === "plan_graph");
		ai.label = longName;
		ai.runtime.current = true;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	const strip = page.locator(".graph-runtime-strip");
	await expect(strip.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
	await expect(page.locator(".graph-runtime-details")).toBeHidden();
	await expect(strip.locator(".graph-current-node")).toHaveCount(2);
	const current = strip.getByRole("button", { name: `Locate current node: ${longName}`, exact: true });
	await current.click();
	await expect(page.locator(".graph-inspector")).toContainText(longName);
	await expect(page.locator(".graph-inspector")).toContainText(longName);
	const viewport = page.locator(".react-flow__viewport");
	const transform = await viewport.getAttribute("style");
	await page.getByRole("button", { name: "Graph details", exact: true }).click();
	await expect(page.locator(".graph-runtime-details")).toContainText(GRAPH_NAME);
	await expect(page.locator(".graph-runtime-details")).toContainText("Finish or stop");
	await page.getByRole("button", { name: "Graph details", exact: true }).click();
	await expect(viewport).toHaveAttribute("style", transform!);
	// A repeated Current click is still an explicit locate command.
	await strip.getByRole("button", { name: "Locate current node: Run shell check" }).click();
	await expect(page.locator(".graph-inspector")).toContainText("Run shell check");
	const metrics = [];
	for (const width of [1440, 720]) {
		await page.setViewportSize({ width, height: 900 });
		await expect(strip).toBeInViewport();
		const geometry = await strip.evaluate(element => ({ height: element.clientHeight, width: element.clientWidth, overflow: element.scrollWidth - element.clientWidth }));
		expect(geometry.height).toBeLessThanOrEqual(40);
		expect(geometry.overflow).toBeLessThanOrEqual(1);
		metrics.push({ viewportWidth: width, ...geometry });
		await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `compact-graph-${width}.png`) });
	}
	await writeFile(join(EVIDENCE_DIR, "compact-graph-metrics.json"), JSON.stringify(metrics));
	expect(fixtureState.commandInvocations).toHaveLength(0);
});

test("the timeline's step details follow live work, open Output in its own tab, keep the pick across tabs and leave the page still", async ({ page }) => {
	fixtureState.progressExtraVisitCount = 30;
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch();
		const body = await response.json();
		// Every other visit has ended; the 31st started last and is still running.
		const base = Date.parse(body.started_at ?? body.created_at);
		body.presentation.visits.forEach((visit: { status: string; attempts: { status: string; symbol: string; started_at?: string; terminal_at?: string }[] }, index: number) => {
			visit.status = "succeeded";
			Object.assign(visit.attempts[0]!, { status: "succeeded", symbol: "done", started_at: new Date(base + index * 1000).toISOString(), terminal_at: new Date(base + index * 1000 + 500).toISOString() });
		});
		const current = body.presentation.visits[30];
		current.status = "running";
		current.attempts[0].status = "running";
		current.attempts[0].symbol = "running";
		delete current.attempts[0].terminal_at;
		current.attempts[0].output = { node_result_id: "tail_result", value_kind: "json", text: '{"status":"working","items":[1,2,3]}', truncated: false, omitted_chars: 0 };
		await route.fulfill({ response, json: body });
	});
	await page.route("**/node-results/tail_result/content", route => route.fulfill({
		status: 200, contentType: "text/plain; charset=utf-8",
		body: JSON.stringify({ status: "working", items: [1, 2, 3] }, null, 2),
	}));
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	const detail = page.locator(".flow-step-detail");
	const follow = page.getByRole("button", { name: /Follow/ });
	// Live: the details show the running step and Follow is on.
	await expect(follow).toHaveAttribute("aria-pressed", "true");
	await expect(detail).toHaveAttribute("data-visit-id", "node_run_plan_loop_29");
	await expect(page.locator('.flow-chart-seg.selected[data-visit-id="node_run_plan_loop_29"]')).toHaveCount(1);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "flowrun-step-follow.png") });

	// Output opens in its own tab; coming back keeps the step.
	await detail.getByRole("button", { name: /output, attempt/ }).click();
	await expect(page.locator(".tab.active")).toContainText("Output");
	await page.locator(".tab.tab-kind-flowrun").click();
	await expect(detail).toHaveAttribute("data-visit-id", "node_run_plan_loop_29");

	// Picking another step stops following; updates leave the page and the pick where they are.
	// Following keeps the end of the Run in view; Fit shows it whole (and stops following).
	await page.getByRole("button", { name: "Fit the whole FlowRun" }).click();
	await page.locator('.flow-chart-seg[data-visit-id="node_run_plan_loop_2"]').click();
	await expect(follow).toHaveAttribute("aria-pressed", "false");
	await expect(detail).toHaveAttribute("data-visit-id", "node_run_plan_loop_2");
	const surface = page.locator(".content-surface");
	const held = await surface.evaluate(element => element.scrollTop);
	fixtureState.progressExtraVisitCount = 40;
	publishFlowTimelineUpdated();
	await expect.poll(() => page.locator(".flow-chart-seg[data-visit-id]").evaluateAll(bars => new Set(bars.map(bar => bar.getAttribute("data-visit-id"))).size)).toBeGreaterThan(33);
	await expect(detail).toHaveAttribute("data-visit-id", "node_run_plan_loop_2");
	expect(Math.abs(await surface.evaluate(element => element.scrollTop) - held)).toBeLessThanOrEqual(4);

	// Current goes back to the work happening now.
	await page.getByRole("button", { name: /^Current/ }).click();
	await expect(detail).toHaveAttribute("data-visit-id", "node_run_plan_loop_29");
	await expect(page.locator(".flow-chart-seg.selected").first()).toBeInViewport();
	expect(fixtureState.commandInvocations).toHaveLength(0);
	fixtureState.progressExtraVisitCount = 0;
});

test("Export SVG saves the drawn Graph as one standalone SVG named after the Graph", async ({ page }) => {
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await expect(page.locator(".react-flow__node").first()).toBeVisible();
	const commandsBefore = fixtureState.commandInvocations.length;
	await page.getByRole("button", { name: "More", exact: true }).click();
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		page.getByRole("menuitem", { name: "Export SVG" }).click(),
	]);
	expect(download.suggestedFilename()).toMatch(/\.svg$/);
	expect(download.suggestedFilename()).toContain(GRAPH_NAME.replace(/[\\/:*?"<>|]+/g, "-"));
	const path = join(EVIDENCE_DIR, "graph-export.svg");
	await download.saveAs(path);
	const svg = await readFile(path, "utf8");
	expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
	for (const label of await page.locator(".graph-node-title").allTextContents()) expect(svg).toContain(label.replace(/&/g, "&amp;").replace(/</g, "&lt;"));
	expect((svg.match(/<g data-node-id=/g) ?? []).length).toBe(await page.locator(".react-flow__node").count());
	// The file opens on its own: it renders in a blank page with every card.
	const viewer = await page.context().newPage();
	await viewer.setContent(svg.replace(/^<\?xml[^>]*>\n/, ""));
	await expect(viewer.locator("svg g[data-node-id]")).toHaveCount(await page.locator(".react-flow__node").count());
	await viewer.close();
	await expect(page.locator(".graph-export-error")).toHaveCount(0);
	expect(fixtureState.commandInvocations.length).toBe(commandsBefore);
});

test("Playback shows the FlowRun's visits on the canvas, Focus centres the running node, and an unfinished Run hands back to live", async ({ page }) => {
	// Rebuild the Run's visits along the Graph's own execution edges: Start → … with known run times.
	let path: string[] = [];
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch();
		const body = await response.json();
		type N = { graph_node_id: string; node_kind: string };
		type E = { edge_id: string; from_node_id: string; to_node_id: string; kind: string };
		const start = (body.graph.nodes as N[]).find(node => node.node_kind === "StartNode")!;
		path = [start.graph_node_id];
		while (path.length < 4) {
			const next = (body.graph.edges as E[]).find(edge => edge.from_node_id === path.at(-1) && !path.includes(edge.to_node_id));
			if (!next) break;
			path.push(next.to_node_id);
		}
		// The AppServer shape: every NodeRun in `nodes` (Start included); Progress visits leave Start out.
		const runTemplate = body.nodes[0];
		const visitTemplate = body.presentation.visits[0];
		const at = (second: number) => new Date(Date.UTC(2026, 9, 25, 0, 0, second)).toISOString();
		const times = [[0, 1], [2, 43], [44, 50], [51, undefined]] as const;
		const runs = path.map((id, index) => {
			const [from, to] = times[index];
			return { ...runTemplate, node_run_id: `playback-run-${id}`, graph_node_id: id, attempt: 1, status: to === undefined ? "running" : "succeeded",
				created_at: at(from), started_at: at(from), terminal_at: to === undefined ? undefined : at(to), selected_edge_id: undefined, ready_event_seq: index + 1 };
		});
		body.nodes = runs;
		body.presentation.visits = runs.slice(1).map(nodeRun => ({ ...visitTemplate, visit_id: `playback-${nodeRun.graph_node_id}`, graph_node_id: nodeRun.graph_node_id, visit_no: 1,
			status: nodeRun.status, started_at: nodeRun.started_at, ended_at: nodeRun.terminal_at, attempts: [{ ...visitTemplate.attempts[0], ...nodeRun }] }));
		body.flow_status = "running";
		body.terminal_at = undefined;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await expect(page.locator(".react-flow__node").first()).toBeVisible();
	expect(path.length).toBeGreaterThanOrEqual(3);
	// First visits stay quiet, including ordinary (non-loop) visits during playback.
	for (const id of path) await expect(page.locator(`.react-flow__node[data-id="${id}"] .graph-node-visit`)).toHaveCount(0);
	const commandsBefore = fixtureState.commandInvocations.length;

	await page.getByRole("button", { name: "Playback", exact: true }).click();
	const controls = page.getByLabel("FlowRun playback");
	await expect(controls).toBeVisible();
	await page.getByRole("button", { name: "Pause playback" }).click();
	await page.getByRole("button", { name: "Restart playback" }).click();
	await page.getByRole("button", { name: "Pause playback" }).click();
	await expect(controls).toContainText("1 / ");
	await expect(page.locator(`.react-flow__node[data-id="${path[1]}"] .graph-node`)).toHaveAttribute("data-playback", "pending");
	await expect(page.locator(`.react-flow__node[data-id="${path[0]}"] .graph-node`)).toHaveAttribute("data-playback", "running");
	await page.keyboard.press("ArrowRight");
	// Crossing an edge shows how long the node it leaves ran, and the edge is drawn on from its source (scheme D).
	await expect(page.locator(".graphPlaybackRan")).toHaveText("ran 1s");
	await expect(page.locator(".graphPlaybackToken .graphPlaybackInk")).toHaveCount(1);
	await expect(page.locator(".graphPlaybackToken .graphPlaybackInk")).toHaveAttribute("pathLength", "1");
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowRight");
	await expect(page.locator(".graphPlaybackRan")).toHaveText("ran 41s");
	await expect(page.locator(".graphPlaybackCaption")).toContainText("ran 41s →");
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "graphPlaybackEdge.png") });
	await page.keyboard.press("ArrowRight");
	await expect(page.locator(`.react-flow__node[data-id="${path[1]}"] .graph-node`)).toHaveAttribute("data-playback", "done");
	await expect(page.locator(`.react-flow__node[data-id="${path[2]}"] .graph-node`)).toHaveAttribute("data-playback", "running");
	// The running node carries the light round its border.
	await expect(page.locator(`.react-flow__node[data-id="${path[2]}"] .graph-node-beam`)).toHaveCount(1);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "graphPlaybackStep.png") });

	// Focus puts the running node in the middle of the canvas.
	await page.getByRole("button", { name: "Follow running nodes" }).click();
	await expect(page.getByRole("button", { name: "Follow running nodes" })).toHaveAttribute("aria-pressed", "true");
	const canvas = page.locator(".react-flow").first();
	const running = page.locator(`.react-flow__node[data-id="${path[2]}"]`);
	await expect.poll(async () => {
		const [c, n] = [await canvas.boundingBox(), await running.boundingBox()];
		return Math.round(Math.hypot(c!.x + c!.width / 2 - (n!.x + n!.width / 2), c!.y + c!.height / 2 - (n!.y + n!.height / 2)));
	}).toBeLessThan(4);

	// The Inspector shows a node as it was at the current playback step: running there, no result yet; a later node not reached.
	await running.click();
	const inspector = page.locator(".graph-inspector");
	await expect(inspector.locator(".graphPlaybackInspector")).toHaveText("Playback: visit 1 at this step; its result comes later.");
	await expect(inspector.locator(".graph-inspector-heading .state-chip")).toHaveText(/running/i);
	await expect(inspector.locator(".inspector-outcome")).toHaveCount(0);
	await page.locator(`.react-flow__node[data-id="${path[3]}"]`).click();
	await expect(inspector.locator(".graphPlaybackInspector")).toHaveText("Playback: not reached yet at this step.");
	// Nothing from the live Run leaks into a node the playback has not reached: no result, attempt or open action.
	await expect(inspector.locator(".inspector-outcome")).toHaveCount(0);
	await expect(inspector.locator(".graph-inspector-table")).not.toContainText("Attempt");
	await expect(inspector.locator(".graph-inspector-action")).toHaveCount(0);
	await page.locator(`.react-flow__node[data-id="${path[1]}"]`).click();
	await expect(inspector.locator(".graphPlaybackInspector")).toHaveText("Playback: visit 1 at this step.");
	await page.getByRole("button", { name: "Close inspector" }).click();

	// Playing on at 5× reaches where the unfinished Run is now and leaves playback for the live view.
	await page.getByLabel("Playback speed").selectOption("5");
	await page.getByRole("button", { name: "Resume playback" }).click();
	await expect(controls).toBeHidden({ timeout: testTime(10_000) });
	await expect(page.getByRole("button", { name: "Playback", exact: true })).toBeVisible();
	await expect(page.locator(".graph-node[data-playback]")).toHaveCount(0);
	expect(fixtureState.commandInvocations.length).toBe(commandsBefore);
});
