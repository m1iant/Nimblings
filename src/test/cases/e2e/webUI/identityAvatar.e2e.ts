import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { FlowRunPageDTO } from "../../../../server";
import { NIMBLING_AVATAR_IDS, TEAMMATE_AVATAR_IDS, captainAvatarId, teammateAvatarId } from "../../../../webUI/components/identityAvatarPolicy";
import { agentConversation, shellOperationDetail, baseUrl, CREATED_TEAMMATE_ID, EVIDENCE_DIR, expectBrowserConsoleErrors, fixtureState, FLOW_RUN_ID, GRAPH_ID, SESSION_ID, publishFlowTimelineUpdated,
	registerWebUiHarnessLifecycle, resetInteractionFixtureState } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { testTime } from "../../../support/common/testTime";

registerWebUiHarnessLifecycle();
const TEAMMATE = "developer";
const CONVERSATION = "conversation_avatar_teammate";
const SPAWN = "tool_invocation_avatar_spawn";

/** Presentation fixtures over the isolated harness DTOs; no provider calls or business data. */
async function installAvatars(page: Page, withModels = false, customizeFlow?: (body: FlowRunPageDTO) => void) {
	resetInteractionFixtureState();
	await page.route(`**/sessions/${SESSION_ID}/teammates`, async route => {
		const response = await route.fetch(); const body = await response.json();
		for (const teammate of body.teammates) teammate.ui = { icon: "groundhog" };
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/teammates/${TEAMMATE}`, async route => {
		const response = await route.fetch(); const body = await response.json();
		body.teammate.ui = { icon: "groundhog" };
		body.teammate.runtime_actor = { actor_id: "actor_avatar_teammate", actor_kind: "teammate", lifecycle: "active", primary_conversation_id: CONVERSATION };
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async route => {
		const response = await route.fetch(); const body = await response.json();
		const model = { status: "available", source: "current_configuration", scope: "agent", provider_id: "fixture", model_id: "gpt-6.1-sol", reasoning_effort: "high", effort_source: "teammate" };
		if (withModels) body.nodes.find((node: { kind: string }) => node.kind === "captain_agent").model_selection = { ...model, scope: "captain" };
		const ref = { kind: "teammate", session_id: SESSION_ID, teammate_id: TEAMMATE };
		body.nodes.push({ element_id: `teammate:${TEAMMATE}`, kind: "teammate", label: "Developer", status: "ready", target_ref: ref,
			...(withModels ? { model_selection: model } : {}),
			page_ref: { page_kind: "teammate", element_id: `teammate:${TEAMMATE}`, target_ref: ref } });
		const nimblingRef = { kind: "conversation", session_id: SESSION_ID, conversation_id: "conversation_agent" };
		body.nodes.push({ element_id: "avatar_nimbling", kind: "nimbling", label: "nimbling 1", status: "ready", target_ref: nimblingRef,
			page_ref: { page_kind: "conversation", element_id: "avatar_nimbling", target_ref: nimblingRef } });
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async route => {
		const response = await route.fetch(); const body = await response.json();
		const node = body.graph.nodes.find((entry: { graph_node_id: string }) => entry.graph_node_id === "plan_graph");
		node.scope_refs.push({ kind: "teammate", session_id: SESSION_ID, teammate_id: TEAMMATE });
		node.badges.push({ kind: "teammate", label: "Developer" });
		node.runtime = { ...node.runtime, status: "running", current: true };
		// The node's execution ran in the Teammate's own Conversation.
		for (const run of body.nodes) if (run.graph_node_id === "plan_graph" && run.ai_node_runtime) {
			run.conversation_id = CONVERSATION;
			run.ai_node_runtime = { ...run.ai_node_runtime, conversation_id: CONVERSATION };
		}
		// The size the layout gives a Teammate-bound AINode card: 28px wider than a plain card, same height.
		const layout = body.graph.layout.nodes.find((entry: { graph_node_id: string }) => entry.graph_node_id === "plan_graph");
		Object.assign(layout, { width: 248, height: 64 });
		customizeFlow?.(body);
		await route.fulfill({ response, json: body });
	});
	// The Teammate's Conversation stands in for the fixture's AINode Conversation, including its steer and queue reads.
	await page.route(`**/sessions/${SESSION_ID}/conversations/${CONVERSATION}/steers*`, async route => {
		const response = await route.fetch({ url: route.request().url().replace(CONVERSATION, "conversation_agent") });
		await route.fulfill({ response, body: (await response.text()).replaceAll("conversation_agent", CONVERSATION) });
	});
	await page.route(`**/sessions/${SESSION_ID}/queue?*`, async route => {
		const url = route.request().url();
		if (!url.includes(encodeURIComponent(`conversation:${CONVERSATION}`))) return route.fallback();
		const response = await route.fetch({ url: url.replace(CONVERSATION, "conversation_agent") });
		await route.fulfill({ response, body: (await response.text()).replaceAll("conversation_agent", CONVERSATION) });
	});
	await page.route(`**/sessions/${SESSION_ID}/conversations/${CONVERSATION}*`, async route => {
		const response = await route.fetch({ url: route.request().url().replace(CONVERSATION, "conversation_agent") });
		const body = JSON.parse((await response.text()).replaceAll("conversation_agent", CONVERSATION));
		body.conversation.owner = { kind: "actor", actor_id: "actor_avatar_teammate", actor_kind: "teammate", teammate_id: TEAMMATE, lifecycle: "active" };
		for (const turn of body.recent_turns) {
			turn.actor = body.conversation.owner; turn.execution_teammate_id = TEAMMATE; turn.node_run_id = "node_run_avatar_visit";
			turn.node_ref = { flow_run_id: FLOW_RUN_ID, graph_node_id: "plan_graph", node_label: "Plan graph" };
		}
		await route.fulfill({ response, json: body });
	});
	const childTurnId = agentConversation().recent_turns[0]!.turn_id.replaceAll("conversation_agent", CONVERSATION);
	const detail = shellOperationDetail();
	detail.operation = { ...detail.operation, operation_id: SPAWN, operation_kind: "tool", tool_id: "tool:agent.spawn", operation_status: "finished", outcome: "success" };
	detail.title = "Review the plan"; detail.summary = "Teammate task"; detail.detail_kind = "agent";
	detail.view = { kind: "agent", tool_invocation_id: SPAWN, tool_id: "tool:agent.spawn", operation_status: "finished", has_prompt: false, spawn_state: "created", child_teammate_id: TEAMMATE, child_actor_kind: "teammate", child_conversation_id: CONVERSATION, child_turn_id: childTurnId, child_turn_status: "completed" };
	detail.evidence_refs = []; detail.content_refs = []; detail.related_refs = []; delete detail.graph_context;
	await page.route(`**/sessions/${SESSION_ID}/operations/${SPAWN}`, route => route.fulfill({ json: detail }));
	const addSpawn = (body: { recent_turns: Array<{ turn_id: string; items: unknown[] }> }) => {
		const turn = body.recent_turns[0];
		const tool = { tool_invocation_id: SPAWN, tool_id: "tool:agent.spawn", detail_availability: "available", operation_status: "finished", outcome: "success",
			operation_ref: { kind: "operation", session_id: SESSION_ID, operation_id: SPAWN },
			agent: { task_label: "Review the plan", prompt_available: false, spawn_state: "created", parent_conversation_id: "conversation_captain", parent_turn_id: turn.turn_id,
				child_teammate_id: TEAMMATE, child_actor_kind: "teammate", child_conversation_id: CONVERSATION, child_turn_id: childTurnId, child_turn_status: "completed" } };
		for (const [index, kind] of ["tool_call", "tool_result"].entries()) turn.items.push({ item_id: `avatar_spawn_${index}`, conversation_id: "conversation_captain", item_ordinal: 100 + index,
			item_kind: kind, producer_turn_id: turn.turn_id, body: { kind: "none" }, artifact_refs: [], tool, created_at: "2026-10-21T00:00:00Z" });
	};
	await page.route(`**/sessions/${SESSION_ID}/conversations/conversation_captain*`, async route => {
		const response = await route.fetch(); const body = await response.json(); addSpawn(body);
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/elements/element_captain_agent*`, async route => {
		const response = await route.fetch(); const body = await response.json(); addSpawn(body.body);
		await route.fulfill({ response, json: body });
	});
}

async function expectAvatar(locator: Locator, id = "groundhog") {
	await expect(locator).toHaveAttribute("data-avatar-id", id);
	await expect.poll(() => locator.locator("img").evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1280);
}

test("FlowRun cells show the Teammate icon before the name and compact live or frozen Running time", async ({ page }) => {
	const clockStart = Date.parse("2026-10-22T12:00:00.000Z");
	const started = clockStart - 58_100;
	// The lazy FlowRun page needs running timers until its detail view has loaded.
	await page.clock.install({ time: new Date(clockStart - 60_000) });
	let ended = false;
	await installAvatars(page, false, body => {
		body.flow_status = ended ? "succeeded" : "running";
		delete body.control_state;
		const visits = body.presentation!.visits;
		const visit = visits.find(visit => visit.graph_node_id === "plan_graph")!;
		const attempt = visit.attempts[0]!;
		const start = new Date(started).toISOString();
		visit.status = attempt.status = ended ? "succeeded" : "running";
		attempt.symbol = ended ? "done" : "running";
		visit.started_at = attempt.started_at = start;
		delete attempt.duration_ms; delete attempt.terminal_at;
		attempt.lifecycle = [
			{ id: "ready", kind: "status", status: "ready", label: "Ready", occurred_at: start },
			{ id: "running", kind: "status", status: "running", label: "Running", occurred_at: start },
		];
		if (ended) {
			attempt.duration_ms = 90_000;
			attempt.terminal_at = new Date(started + 90_000).toISOString();
			attempt.lifecycle.push({ id: "end", kind: "status", status: "succeeded", label: "Succeeded", occurred_at: attempt.terminal_at });
		}
		const anonymous = structuredClone(visit);
		anonymous.visit_id = "anonymous-visit"; anonymous.graph_node_id = "anonymous-ai";
		anonymous.label = "Anonymous AINode";
		body.graph.nodes.push({ ...structuredClone(body.graph.nodes.find(node => node.graph_node_id === "plan_graph")!), graph_node_id: "anonymous-ai", scope_refs: [] });
		const historical = structuredClone(visit);
		historical.visit_id = "past-visit";
		historical.label = "Read-only investigator defining the scope and preserving the full deliverable with this very long node name";
		historical.status = "succeeded";
		const past = historical.attempts[0]!;
		past.status = "succeeded"; past.symbol = "done"; past.duration_ms = 5_400_000;
		past.started_at = new Date(started - 7_200_000).toISOString();
		past.terminal_at = new Date(started - 1_800_000).toISOString();
		past.lifecycle = [
			{ id: "past-ready", kind: "status", status: "ready", label: "Ready", occurred_at: past.started_at },
			{ id: "past-running", kind: "status", status: "running", label: "Running", occurred_at: past.started_at },
			{ id: "past-end", kind: "status", status: "succeeded", label: "Succeeded", occurred_at: past.terminal_at },
		];
		body.presentation!.visits = [visit, historical, anonymous, ...visits.filter(v => v !== visit)];
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	// The FlowRun timeline: the portrait sits in the row name, the live step in the details.
	const row = page.locator(".flow-chart-row").filter({ has: page.locator(".flow-chart-avatar") }).first();
	const portrait = row.locator(".flow-chart-avatar");
	await expectAvatar(portrait);
	await expect(portrait).toHaveCSS("opacity", "1");
	await expect(portrait).toHaveAttribute("title", "Developer");
	const detail = page.locator(".flow-step-detail");
	await row.locator('.flow-chart-seg:not([data-visit-id="past-visit"])').first().click();
	await expect(detail.locator(".flow-step-avatar")).toHaveCount(1);
	const liveVisit = await detail.getAttribute("data-visit-id");
	expect(liveVisit).toBeTruthy();
	const duration = detail.locator('[data-lifecycle-status="running"] .flow-attempt-duration');
	await page.clock.pauseAt(new Date(clockStart + 1000));
	await expect(duration).toHaveText("59s");
	await page.clock.runFor(1000);
	await expect(duration).toHaveText("1m");
	await page.clock.resume();
	await page.locator('.flow-chart-seg[data-visit-id="past-visit"]').click();
	await expect(detail.locator('[data-lifecycle-status="running"] .flow-attempt-duration')).toHaveText("1.5h");
	await page.locator(`.flow-chart-seg[data-visit-id="${liveVisit}"]`).click();
	await expect(detail).toHaveAttribute("data-visit-id", liveVisit!);
	const anonymousRow = page.locator(".flow-chart-row").filter({ has: page.locator('.flow-chart-seg[data-visit-id="anonymous-visit"]') });
	await expect(anonymousRow).toHaveCount(1);
	await expect(anonymousRow.locator(".flow-chart-avatar")).toHaveCount(0);
	const nonAiRow = page.locator(".flow-chart-row").filter({ has: page.locator(".flow-chart-label", { hasText: "Run shell check" }) });
	await expect(nonAiRow).toHaveCount(1);
	await expect(nonAiRow.locator(".flow-chart-avatar")).toHaveCount(0);
	const metrics = [];
	for (const width of [1440, 720]) {
		await page.setViewportSize({ width, height: 900 });
		const geometry = await portrait.evaluate(image => {
			const cell = image.closest(".flow-chart-name")!.getBoundingClientRect(), rect = image.getBoundingClientRect();
			const text = image.parentElement!.querySelector(".flow-chart-label")!.getBoundingClientRect();
			return { size: rect.width, within: rect.left >= cell.left && rect.right <= cell.right && rect.top >= cell.top && rect.bottom <= cell.bottom,
				beforeText: rect.right <= text.left, overflow: document.documentElement.scrollWidth - innerWidth };
		});
		expect(geometry).toEqual({ size: 20, within: true, beforeText: true, overflow: 0 });
		metrics.push({width, ...geometry});
		await page.locator('.flow-chart').screenshot({ path: join(EVIDENCE_DIR, 'screenshots', `flow-portraits-${width}.png`) });
	}
	ended = true;
	await expect(detail.locator('[data-lifecycle-status="succeeded"]')).toBeVisible({timeout: testTime(10000)});
	await expect(duration).toHaveText("1m");
	await page.waitForTimeout(1100);
	await expect(duration).toHaveText("1m");
	await expect(detail.locator('.flow-step-lifecycle time')).toHaveCount(2);
	await detail.getByRole("button", { name: /^Open (this attempt's )?conversation$/ }).click();
	// The node ran in the Teammate's own Conversation, so its Teammate tab opens.
	await expect(page.locator('.tab-trigger[aria-selected="true"]')).toContainText('Developer');
	await writeFile(join(EVIDENCE_DIR, 'flow-portraits-metrics.json'), JSON.stringify(metrics));
	expect(fixtureState.commandInvocations).toHaveLength(0);
});

test("identity leaves align to the navigation inset without an empty caret; actual branches still toggle", async ({ page }) => {
	await installAvatars(page, true);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const teammate = page.locator(`[data-tree-item-id="teammate:${TEAMMATE}"]`);
	await expectAvatar(teammate.locator(".identity-avatar"));
	const model = teammate.locator("..").locator(".agent-model-badge");
	await expect(model.locator(".agent-model-name")).toHaveAttribute("title", "gpt-6.1-sol");
	await expect(model.locator(".agent-model-name")).toHaveText("Sol");
	await expect(model.locator(".agent-model-effort")).toHaveText("High");
	await teammate.locator(".tree-item-label").evaluate(element => { element.textContent = "Captain context and delivery reviewer"; });
	const metrics = [];
	for (const width of [1440, 720]) {
		await page.setViewportSize({ width, height: 900 });
		const geometry = await teammate.evaluate(element => {
			const row = element.parentElement!;
			const captainItem = document.querySelector('[data-tree-kind="captain"] .identity-avatar')!;
			const avatar = element.querySelector(".identity-avatar")!.getBoundingClientRect();
			const badge = row.querySelector(".agent-model-badge")!.getBoundingClientRect();
			return { inset: avatar.x - row.getBoundingClientRect().x,
				captainDifference: Math.abs(captainItem.getBoundingClientRect().x - avatar.x),
				modelOnRow: Math.abs(avatar.y + avatar.height / 2 - badge.y - badge.height / 2) <= 2,
				caret: row.querySelectorAll(".tree-caret").length, overflow: document.documentElement.scrollWidth - innerWidth };
		});
		expect(geometry).toEqual({ inset: 6, captainDifference: 0, modelOnRow: true, caret: 0, overflow: 0 });
		metrics.push({ width, ...geometry });
		await page.locator(".tree-nav").screenshot({ path: join(EVIDENCE_DIR, "screenshots", `sidebar-inset-${width}.png`) });
	}
	const branch = page.locator('.tree-title[data-tree-kind="group"]', { hasText: "Graphs" }).locator("..").locator(".tree-caret");
	await expect(branch).toHaveAttribute("aria-expanded", "true");
	await branch.click();
	await expect(page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`)).toBeHidden();
	await branch.click();
	await expect(page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`)).toBeVisible();
	const resize = page.getByRole("separator", { name: "Resize navigation", exact: true });
	await resize.press("Home");
	await expect(resize).toHaveAttribute("aria-valuenow", "184");
	expect(await teammate.locator("..").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
	await resize.press("ArrowRight");
	await expect(resize).toHaveAttribute("aria-valuenow", "200");
	await writeFile(join(EVIDENCE_DIR, "sidebar-inset-metrics.json"), JSON.stringify(metrics));
	expect(fixtureState.commandInvocations).toHaveLength(0);
});

for (const theme of ["classic", "notebook"]) test(`short graph edges keep a moving direction mark (${theme})`, async ({ page }, info) => {
	await installAvatars(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	const edge = page.locator('.react-flow__edge[data-id="edge_shell_finish"]');
	await expect(edge.locator(".graph-edge")).toBeAttached();
	const length = await edge.locator(".graph-edge").evaluate(element => (element as SVGPathElement).getTotalLength());
	expect(length).toBeGreaterThan(0);
	expect(length).toBeLessThan(80);
	await page.waitForTimeout(700);
	await page.screenshot({ path: info.outputPath(`short-edge-${theme}-1440.png`) });
	await expect(edge.locator(".graph-edge-mark")).toHaveCount(1);
	const motion = edge.locator(".graph-edge-mark animateMotion");
	await expect(motion).toHaveCount(1);
	expect(parseFloat((await motion.getAttribute("dur"))!)).toBeGreaterThanOrEqual(6);
	const position = () => edge.locator(".graph-edge-mark").evaluate(element => {
		const box = element.getBoundingClientRect(); return { x: box.x, y: box.y };
	});
	const before = await position();
	await page.waitForTimeout(700);
	const after = await position();
	expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeGreaterThan(1);
});

for (const theme of ["classic", "notebook"]) test(`graph direction animation survives node selection and live Flow refresh (${theme})`, async ({ page }, info) => {
	let revision = 0;
	await installAvatars(page, false, body => {
		body.updated_at = `2026-11-22T12:00:0${revision}.000Z`;
		// The running Shell advances between internal steps without changing its layout.
		const shell = body.graph.nodes.find(node => node.graph_node_id === "run_shell")!;
		shell.runtime = { ...shell.runtime!, status: revision ? "ready" : "running", started: true };
	});
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	const motion = page.locator('.react-flow__edge[data-id="edge_finish_retry"] .graph-edge-mark animateMotion').first();
	await expect(motion).toBeAttached();
	await page.waitForTimeout(1200);
	const original = (await motion.elementHandle())!;
	const ancestors = await original.evaluateHandle(element => {
		const nodes: Element[] = []; for (let node: Element | null = element; node; node = node.parentElement) nodes.push(node);
		return nodes;
	});
	const sample = () => original.evaluate(element => {
		const animation = element as SVGAnimationElement;
		return { connected: animation.isConnected, time: animation.getCurrentTime(), start: animation.getStartTime(),
			path: animation.getAttribute("path"), duration: animation.getAttribute("dur") };
	});
	const before = await sample();
	await page.screenshot({ path: info.outputPath(`continuous-edge-${theme}-1440.png`) });
	await page.locator('.react-flow__node[data-id="plan_graph"]').click();
	await expect(page.locator(".graph-inspector")).toContainText("Plan graph");
	const selected = await sample();
	const selectedSame = await motion.evaluate((element, old) => element === old, original);
	const selectionAncestors = await ancestors.evaluate(nodes => nodes.map(node => ({ tag: node.tagName, cls: node.getAttribute("class"), connected: node.isConnected })));
	const refreshOriginal = (await motion.elementHandle())!;
	const refreshBefore = await refreshOriginal.evaluate(element => (element as SVGAnimationElement).getCurrentTime());
	const response = page.waitForResponse(reply => reply.url().endsWith(`/flow-runs/${FLOW_RUN_ID}`) && reply.status() === 200);
	revision++;
	publishFlowTimelineUpdated();
	await response;
	await page.waitForTimeout(300);
	const refreshed = await sample();
	const refreshedSame = await motion.evaluate((element, old) => element === old, original);
	const refreshRetained = await motion.evaluate((element, old) => element === old, refreshOriginal);
	console.log(JSON.stringify({ theme, before, selected, selectedSame, refreshed, refreshedSame, selectionAncestors, refreshBefore, refreshRetained }));
	await writeFile(info.outputPath("animation-continuity.json"), JSON.stringify({ theme, before, selected, selectedSame, refreshed, refreshedSame, selectionAncestors, refreshBefore, refreshRetained }));
	expect(selectedSame).toBe(true);
	expect(refreshedSame).toBe(true);
	expect(refreshRetained).toBe(true);
	for (const current of [selected, refreshed]) {
		expect(current.connected).toBe(true);
		expect(current.time).toBeGreaterThan(before.time);
		expect(current.start).toBe(before.start);
		expect(current.path).toBe(before.path);
		expect(current.duration).toBe(before.duration);
	}
});

test("direction triangles walk each edge toward its arrow in the destination's type hue, sparse on long routes, still when hidden or reduced", async ({ page }) => {
	await installAvatars(page);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	const edge = (id: string) => page.locator(`.react-flow__edge[data-id="${id}"]`);
	const ai = edge("edge_start_plan");
	const retry = edge("edge_finish_retry");
	await expect(ai.locator(".graph-edge-direction")).toHaveAttribute("data-target-kind", "AINode");
	await expect(retry.locator(".graph-edge-direction")).toHaveAttribute("data-target-kind", "ToolNode");
	// Marks take the destination's type hue (AINode purple); a loop's return stays blue.
	const color = (locator: typeof ai) => locator.locator(".graph-edge-direction").evaluate(element => getComputedStyle(element).color);
	expect(await color(ai)).toBe("rgb(138, 108, 201)");
	expect(await color(retry)).toBe("rgb(61, 116, 196)");
	const metrics = await Promise.all([ai, retry].map(locator => locator.evaluate(element => {
		const base = element.querySelector<SVGPathElement>(".graph-edge")!;
		return { length: base.getTotalLength(), marks: element.querySelectorAll(".graph-edge-mark").length,
			motion: element.querySelectorAll(".graph-edge-mark animateMotion").length,
			pointerEvents: getComputedStyle(element.querySelector(".graph-edge-direction")!).pointerEvents };
	})));
	// About one mark per 90 units of route, at least one on short edges.
	for (const value of metrics) {
		expect(value.marks).toBe(Math.max(1, Math.floor((value.length - 40) / 90)));
		expect(value.pointerEvents).toBe("none");
	}
	expect(metrics[1].length).toBeGreaterThan(150);
	expect(metrics[1].marks).toBeGreaterThan(metrics[0].marks);
	expect(metrics[1].motion).toBe(metrics[1].marks);
	// They move: the first mark is somewhere else a moment later.
	const where = () => retry.locator(".graph-edge-mark").first().evaluate(element => { const box = element.getBoundingClientRect(); return [box.x, box.y]; });
	const first = await where();
	await page.waitForTimeout(700);
	const second = await where();
	expect(Math.hypot(first[0] - second[0], first[1] - second[1])).toBeGreaterThan(2);
	// The marks sit on the edge itself: an ordinary execution edge stays solid, a loop's return stays dashed.
	await expect(edge("edge_plan_shell").locator(".graph-edge")).toHaveCSS("stroke-dasharray", "none");
	await expect(edge("edge_finish_retry").locator(".graph-edge")).toHaveCSS("stroke-dasharray", "6px, 5px");
	for (const width of [1440, 720]) {
		await page.setViewportSize({ width, height: 900 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
		await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `edge-marks-${width}.png`) });
	}
	// The whole Inspector covering the canvas, or a hidden canvas, stops them: the marks stand still.
	await page.getByRole("button", { name: "plan_doc", exact: true }).click();
	await expect(page.locator(".graph-inspector")).toContainText("plan_doc");
	await expect(edge("edge_plan_shell").locator(".graph-edge")).toHaveClass(/selected/);
	await page.getByRole("button", { name: "Expand inspector", exact: true }).click();
	await expect(retry.locator(".graph-edge-mark animateMotion")).toHaveCount(0);
	await expect(retry.locator(".graph-edge-mark")).toHaveCount(metrics[1].marks);
	await page.getByRole("button", { name: "Restore split view", exact: true }).click();
	await expect(retry.locator(".graph-edge-mark animateMotion")).toHaveCount(metrics[1].marks);
	const canvas = page.locator(".graph-stage");
	await canvas.evaluate(element => { element.style.display = "none"; });
	await expect(canvas).toHaveClass(/graph-motion-paused/);
	await canvas.evaluate(element => { element.style.removeProperty("display"); });
	await expect(canvas).not.toHaveClass(/graph-motion-paused/);
	await writeFile(join(EVIDENCE_DIR, "edge-mark-metrics.json"), JSON.stringify({ first, second, metrics }));
	expect(fixtureState.commandInvocations).toHaveLength(0);
});

test("Teammate editor previews, saves and reloads shared avatar choices", async ({ page }) => {
	resetInteractionFixtureState();
	const original = fixtureState.teammates.get(TEAMMATE);
	if (!original) throw new Error("Developer fixture missing");
	fixtureState.teammates.set(TEAMMATE, { ...original, ui: { color: "blue", icon: "cat" } });
	try {
		await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
		await page.getByRole("button", { name: "Teammates", exact: true }).click();
		const picker = page.locator(".teammate-icon-picker");
		await expectAvatar(picker.locator("summary .identity-avatar"), "cat");
		await picker.locator("summary").click();
		await expect(picker.getByRole("radio")).toHaveCount(TEAMMATE_AVATAR_IDS.length + 1);
		for (const id of ["ant", "bee", "caterpillar"]) await expect(picker.locator(`input[value="${id}"]`)).toHaveCount(1);
		await picker.getByRole("radio", { name: "Radio Telescope", exact: true }).check();
		const preview = picker.locator("summary .identity-avatar");
		await expectAvatar(preview, "radio-telescope");
		await expect(preview.locator("img")).toHaveAttribute("src", /\/sheets\/03\.png$/);
		await expect(preview.locator("img")).toHaveCSS("left", "-72px");
		await expect(preview.locator("img")).toHaveCSS("top", "-72px");
		for (const width of [1440, 720]) {
			await page.setViewportSize({ width, height: 900 });
			await picker.scrollIntoViewIfNeeded();
			expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
			const options = picker.locator(".teammate-icon-options");
			expect(await options.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
			await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `teammate-icon-picker-${width}.png`) });
		}
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByText("Teammate saved.", { exact: true })).toBeVisible();
		expect(fixtureState.teammates.get(TEAMMATE)?.ui).toEqual({ color: "blue", icon: "radio-telescope" });
		await expectAvatar(page.locator(".teammate-list-select", { hasText: original.name }).locator(".identity-avatar"), "radio-telescope");
		await page.reload();
		await page.getByRole("button", { name: "Teammates", exact: true }).click();
		await expectAvatar(picker.locator("summary .identity-avatar"), "radio-telescope");
		await page.getByRole("button", { name: "New teammate", exact: true }).click();
		const editor = page.locator(".teammate-editor");
		await editor.getByLabel("Name", { exact: false }).fill("Icon inspector");
		await editor.getByLabel("Description", { exact: false }).fill("Investigates implementation details");
		await editor.getByLabel("Prompt", { exact: false }).fill("Inspect carefully");
		await picker.locator("summary").click();
		const microscope = picker.getByRole("radio", { name: "Microscope", exact: true });
		await microscope.focus();
		await microscope.press("Space");
		await expect(microscope).toBeChecked();
		await page.getByRole("button", { name: "Create", exact: true }).click();
		await expect(page.getByText("Teammate created.", { exact: true })).toBeVisible();
		expect(fixtureState.teammates.get(CREATED_TEAMMATE_ID)?.ui).toEqual({ icon: "microscope" });
		await expectAvatar(picker.locator("summary .identity-avatar"), "microscope");
	} finally {
		fixtureState.teammates.set(TEAMMATE, original);
		fixtureState.teammates.delete(CREATED_TEAMMATE_ID);
	}
});

test("shares Teammate icons across sidebar, delegation, conversation visits, Tabs and exact historical AINode; Nimbling icon survives reload", async ({ page }) => {
	await installAvatars(page);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await expect(page.locator('[data-tree-kind="captain"] .identity-avatar')).toHaveAttribute("data-avatar-id", captainAvatarId(SESSION_ID));
	const teammateRow = page.locator(`[data-tree-item-id="teammate:${TEAMMATE}"]`);
	await expectAvatar(teammateRow.locator(".identity-avatar"));
	const spawn = page.locator(`[data-tool-invocation-id="${SPAWN}"]`);
	await expectAvatar(spawn.locator(".identity-avatar"));
	await spawn.getByRole("button", { name: "Open detail", exact: true }).click();
	await expect(page.locator(".tab.active.tab-kind-operation")).toBeVisible();
	const task = page.locator(`.agent-task-execution .conversation-page[data-conversation-id="${CONVERSATION}"]`);
	await expect(task).toBeVisible();
	await expectAvatar(task.locator(".conversation-segment-label .identity-avatar").first());
	await teammateRow.click();
	await expectAvatar(page.locator(".tab-kind-teammate .identity-avatar"));
	await expectAvatar(page.locator(".conversation-segment-label .identity-avatar").first());
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "identity-conversation.png") });
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	const node = page.locator('.react-flow__node[data-id="plan_graph"]');
	await expectAvatar(node.locator(".graph-identity-avatar"));
	await node.click();
	await page.getByRole("button", { name: "Open conversation", exact: true }).click();
	// The node's Conversation opens in its own tab (the Teammate's tab when it is the Teammate's own
	// Conversation); the tab carries the bound Teammate's icon (the page has no title line).
	await expectAvatar(page.locator(".tab.active .identity-avatar"));
	const nimblingRow = page.locator('[data-tree-item-id="avatar_nimbling"]');
	const nimblingId = await nimblingRow.locator(".identity-avatar").getAttribute("data-avatar-id");
	if (!nimblingId) throw new Error("Nimbling avatar missing");
	expect(NIMBLING_AVATAR_IDS).toContain(nimblingId);
	// Hovering a Nimbling's icon names that Nimbling, not just its kind.
	const nimblingName = await nimblingRow.locator(".identity-avatar").getAttribute("title");
	expect(nimblingName).toBe("Nimbling 1");
	await expect(nimblingRow).toContainText(nimblingName!);
	await expect(teammateRow.locator(".identity-avatar")).toHaveAttribute("title", "Developer");
	await nimblingRow.click();
	await expectAvatar(page.locator('.tab-kind-agent[role="presentation"] .identity-avatar'), nimblingId);
	await page.reload();
	await expectAvatar(page.locator('[data-tree-item-id="avatar_nimbling"] .identity-avatar'), nimblingId);
	expect(fixtureState.commandInvocations).toHaveLength(0);
});

test("Graph card shows the Teammate icon opaque, between the type icon and the title, without covering it or growing taller", async ({ page }) => {
	await installAvatars(page);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	const node = page.locator('.react-flow__node[data-id="plan_graph"]');
	await expectAvatar(node.locator(".graph-identity-avatar"));
	await expect(node.locator(".graph-badge.teammate")).toHaveCount(0);
	const original = await node.locator(".graph-node-title").textContent();
	if (!original) throw new Error("Graph title missing");
	for (const width of [1440, 720]) {
		await page.setViewportSize({ width, height: 900 });
		for (const title of [original, "Read-only reviewer checking resolved items and new issues", "Review all candidate changes, the final installation approval and review results"]) {
			await node.locator(".graph-node-title").evaluate((element, text) => { element.textContent = text; }, title);
			const geometry = await node.evaluate(element => {
				const avatar = element.querySelector<HTMLElement>(".graph-identity-avatar");
				if (!avatar) throw new Error("Graph avatar missing");
				const sheet = avatar.querySelector("img")!;
				const card = element.querySelector<HTMLElement>(".graph-node")!.getBoundingClientRect();
				const kindIcon = element.querySelector<HTMLElement>(".graph-node-icon")!.getBoundingClientRect();
				const icon = avatar.getBoundingClientRect(), text = element.querySelector<HTMLElement>(".graph-node-title")!.getBoundingClientRect();
				const scale = card.width / element.querySelector<HTMLElement>(".graph-node")!.offsetWidth;
				return { width: avatar.offsetWidth, height: avatar.offsetHeight, opacity: getComputedStyle(avatar).opacity,
					croppedSheet: sheet.offsetParent === avatar && getComputedStyle(avatar).overflow === "hidden"
						&& sheet.offsetWidth === avatar.offsetWidth * 4 && sheet.offsetHeight === avatar.offsetHeight * 4,
					card: [Math.round(card.width / scale), Math.round(card.height / scale)],
					// The card reads: type icon, then the portrait, then the type name above the title.
					afterTypeIcon: kindIcon.right <= icon.left, besideTitle: icon.right <= text.left,
					centered: Math.abs((icon.top + icon.bottom) / 2 - (card.top + card.bottom) / 2) <= 2 * scale,
					insideCard: icon.left >= card.left && icon.bottom <= card.bottom,
					titleInsideCard: text.bottom <= card.bottom + .5,
					// The pointer reaches the icon itself, so the browser shows its name on hover.
					name: avatar.title, hovered: document.elementFromPoint((icon.left + icon.right) / 2, (icon.top + icon.bottom) / 2) === avatar,
					overflow: document.documentElement.scrollWidth - innerWidth };
			});
			expect(geometry).toEqual({ width: 22, height: 22, opacity: "1", croppedSheet: true, card: [248, 64], afterTypeIcon: true, besideTitle: true,
				centered: true, insideCard: true, titleInsideCard: true, name: "Developer", hovered: true, overflow: 0 });
		}
		await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `identity-graph-${width}.png`) });
	}
	await expect(page.locator('.graph-node:not([data-node-kind="AINode"]) .identity-avatar')).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Out guard for Plan graph", exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Out guard for Plan graph", exact: true }).click();
	await expect(page.locator(".graph-inspector")).toContainText("Output guard · Plan graph");
	expect(fixtureState.commandInvocations).toHaveLength(0);
});


test("a loading Teammate keeps an empty avatar slot until its saved icon arrives", async ({page}) => {
 await installAvatars(page);
 let release!: () => void;
 const ready = new Promise<void>(resolve => {release=resolve;});
 await page.route(`**/sessions/${SESSION_ID}/teammates`,async route => {await ready;await route.fallback();});
 try {
  await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
  const row = page.locator('[data-tree-item-id="teammate:developer"]').locator('xpath=..');
  const slot = row.locator('.identity-avatar-placeholder');
  await expect(slot).toBeVisible();
  const before = await slot.boundingBox();
  expect(before?.width).toBe(30); expect(before?.height).toBe(30);
  await expect(row.locator('.identity-avatar img')).toHaveCount(0);
  release();
  const image = row.locator('.identity-avatar[data-avatar-id]');
  await expect(image).toHaveAttribute('data-avatar-id','groundhog');
  const after = await image.boundingBox();
  expect(after?.width).toBe(before?.width); expect(after?.height).toBe(before?.height);
 } finally {release();}
});

for (const result of ["missing", "failed"] as const) test(`a ${result} Teammate list settles on its stable fallback avatar`, async ({page}) => {
	await installAvatars(page);
	let failedResponses = 0;
	page.on("response", response => {
		if (response.status() === 500 && new URL(response.url()).pathname === `/sessions/${SESSION_ID}/teammates`) {
			expectBrowserConsoleErrors(page, Array.from({length:++failedResponses},
				() => "Failed to load resource: the server responded with a status of 500 (Internal Server Error)"));
		}
	});
	await page.route(`**/sessions/${SESSION_ID}/teammates`, async route => {
		await route.fulfill({ status: result === "failed" ? 500 : 200, contentType: "application/json",
			json: result === "failed" ? {status:"unavailable"} : {status:"ok",session_id:SESSION_ID,teammates:[]} });
	});
	const waitForTeammateList = () => {
		let responses = 0;
		// A 500 settles after the initial read and three default Query retries (1s, 2s, 4s).
		// Observe the real responses before starting the avatar's separate visibility deadline.
		return page.waitForResponse(response => new URL(response.url()).pathname === `/sessions/${SESSION_ID}/teammates`
			&& response.status() === (result === "failed" ? 500 : 200) && ++responses === (result === "failed" ? 4 : 1));
	};
	await Promise.all([waitForTeammateList(), page.goto(`${baseUrl}/ui?session=${SESSION_ID}`)]);
	const row = page.locator('[data-tree-item-id="teammate:developer"]').locator('xpath=..');
	const image = row.locator(".identity-avatar[data-avatar-id]");
	await expect(image).toBeVisible();
	const identity = teammateAvatarId(TEAMMATE);
	await expect(image).toHaveAttribute("data-avatar-id", identity);
	await expect(row.locator(".identity-avatar-placeholder")).toHaveCount(0);
	await Promise.all([waitForTeammateList(), page.reload()]);
	await expect(row.locator(".identity-avatar[data-avatar-id]")).toHaveAttribute("data-avatar-id", identity);
});
