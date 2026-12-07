import { evaluateAsyncDesk, type AsyncDeskFacts } from "./scenarioAsyncDeskChecks";
import { expect, type Page } from "@playwright/test";
import type { TeammateListDTO, TeammateReadDTO, FlowRunPageDTO } from "../../../../server";
import { readScenarioFlow } from "../../../support/e2e/scenarioCurrentPresentation.support";
import { checkParallelCanvas, checkParallelBehavior } from "./scenarioParallelChecks";

/**
 * Product checks every normalized Scenario runs after its strict Replay, generic over the recorded data:
 * the Graph page of each Run, one AINode conversation per Graph, Teammates, and per-Scenario results.
 */

type Observe = (value: unknown) => void;

/** Open a Run's Graph from its FlowRun page and check it against that Run's own data. */
export async function checkScenarioRunGraph(page: Page, origin: string, sessionId: string, flowRunId: string, observe: Observe, capture?: (name: string) => Promise<void>) {
	await page.locator(`.tree-title[data-tree-item-id=${JSON.stringify(`flow-run:${flowRunId}`)}]`).click();
	const flowRun = await readScenarioFlow(page, origin, sessionId, flowRunId);
	await page.locator(".flow-run-page, .content-surface").getByRole("button", { name: "Open in Graph" }).first().click();
	const graphPage = page.locator(`.graph-page[data-graph-id=${JSON.stringify(flowRun.graph_id)}]`);
	await expect(graphPage).toBeVisible();
	const nodes = graphPage.locator(".react-flow__node");
	await expect(nodes).toHaveCount(flowRun.graph.nodes.length);
	await expect(graphPage.locator(".react-flow__edge")).toHaveCount(flowRun.graph.edges.length);
	await page.getByRole("button", { name: "Fit all" }).click();
	await page.waitForTimeout(400);

	// Cards never overlap one another.
	const boxes = await nodes.evaluateAll(elements => elements.map(element => {
		const box = element.getBoundingClientRect();
		return { id: element.getAttribute("data-id"), left: box.left, top: box.top, right: box.right, bottom: box.bottom };
	}));
	const overlaps: string[] = [];
	for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
		const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
		const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
		if (width > 1 && height > 1) overlaps.push(`${a.id}×${b.id}`);
	}
	expect(overlaps, "Graph nodes must not overlap").toEqual([]);
	// A Graph with a parallel section also gets its boxes, titles and edges checked; the boxes are an overlay,
	// so the node and edge counts asserted above stay the plain Graph's.
	if (flowRun.graph.regions?.some(region => region.kind === "parallel")) {
		await checkParallelCanvas(page, graphPage, flowRun, observe);
		await capture?.("parallel-graph-finished");
	}

	// The current canvas labels repeated visits (#2, #3, …); a first visit has no badge.
	for (const node of flowRun.graph.nodes) {
		const visits = flowRun.presentation?.visits.filter(visit => visit.graph_node_id === node.graph_node_id) ?? [];
		const count = visits.length ? Math.max(...visits.map(visit => visit.visit_no)) : flowRun.nodes.filter(run => run.graph_node_id === node.graph_node_id).length;
		const badge = graphPage.locator(`.react-flow__node[data-id=${JSON.stringify(node.graph_node_id)}] .graph-node-visit`);
		await expect(badge, `visit mark on ${node.graph_node_id}`).toHaveCount(count > 1 ? 1 : 0);
		if (count > 1) await expect(badge).toHaveText(`#${count}`);
	}

	const inspector = page.locator(".graph-inspector");
	// One Decision that ran: the Inspector names the branch its run selected.
	const decision = flowRun.graph.nodes.find(node => node.node_kind === "DecisionNode" && flowRun.nodes.some(run => run.graph_node_id === node.graph_node_id && run.selected_edge_id));
	if (decision) {
		const run = [...flowRun.nodes].reverse().find(item => item.graph_node_id === decision.graph_node_id && item.selected_edge_id)!;
		const target = flowRun.graph.nodes.find(node => node.graph_node_id === flowRun.graph.edges.find(edge => edge.edge_id === run.selected_edge_id)?.to_node_id);
		await graphPage.locator(`.react-flow__node[data-id=${JSON.stringify(decision.graph_node_id)}]`).click();
		await expect(inspector.locator(".inspector-outcome h4")).toHaveText(/^Decision: /);
		if (target) await expect(inspector.locator(".inspector-outcome")).toContainText(`Next: ${target.label}`);
		await page.getByRole("button", { name: "Close inspector" }).click();
	}
	// One Guard: its area opens in the Inspector.
	const guarded = flowRun.graph.nodes.find(node => node.guards?.length);
	if (guarded) {
		await graphPage.locator(`.react-flow__node[data-id=${JSON.stringify(guarded.graph_node_id)}] .graph-port`).first().click();
		await expect(inspector).toBeVisible();
		await expect(inspector).toContainText(/guard/i);
		await page.getByRole("button", { name: "Close inspector" }).click();
	}

	// The visual playback plays this Run from Start to its end without errors.
	const playbackButton = page.getByRole("button", { name: "Playback", exact: true });
	let playbackSteps = 0;
	if (await playbackButton.count()) {
		await playbackButton.click();
		await page.getByRole("button", { name: "Pause playback" }).click();
		playbackSteps = Number(((await page.locator(".graphPlaybackCount").textContent()) ?? "").split("/")[1]);
		expect(playbackSteps).toBeGreaterThan(1);
		for (let step = 1; step < playbackSteps; step++) await page.getByRole("button", { name: "Next step" }).click();
		await expect(page.locator(".graphPlaybackCount")).toHaveText(`${playbackSteps} / ${playbackSteps}`);
		if (flowRun.terminal_at) await expect(page.locator(".graphPlaybackCaption")).toHaveText(`FlowRun ${flowRun.flow_status}`);
		await page.getByRole("button", { name: "Exit playback" }).click();
		await expect(page.locator(".graph-node[data-playback]")).toHaveCount(0);
	}

	await checkOneAINodeConversation(page, flowRun, graphPage);
	observe({ flowRun: flowRunId, nodes: flowRun.graph.nodes.length, edges: flowRun.graph.edges.length, decision: decision?.graph_node_id, guard: guarded?.graph_node_id, playbackSteps });
}

/** The first AINode this Run reached: its conversation opens, and one tool detail opens from it. */
async function checkOneAINodeConversation(page: Page, flowRun: FlowRunPageDTO, graphPage: ReturnType<Page["locator"]>) {
	const aiNode = flowRun.graph.nodes.find(node => node.node_kind === "AINode" && flowRun.nodes.some(run => run.graph_node_id === node.graph_node_id && run.started_at));
	if (!aiNode) return;
	await graphPage.locator(`.react-flow__node[data-id=${JSON.stringify(aiNode.graph_node_id)}]`).click();
	await page.locator(".graph-inspector").getByRole("button", { name: "Open conversation" }).click();
	// The node opens the exact Conversation its latest attempt ran in (the Teammate's own tab when it is
	// that Teammate's Conversation), never a separate AINode page.
	const latest = flowRun.nodes.filter(run => run.graph_node_id === aiNode.graph_node_id && run.started_at)
		.sort((a, b) => (a.ready_event_seq ?? 0) - (b.ready_event_seq ?? 0)).at(-1);
	const conversationId = latest?.ai_node_runtime?.conversation_id ?? latest?.ai_node_interaction?.conversation_id;
	expect(conversationId, `AINode ${aiNode.graph_node_id} has an owning Conversation`).toBeTruthy();
	const conversation = page.locator(`.conversation-page[data-conversation-id=${JSON.stringify(conversationId)}]:visible`);
	await expect(conversation).toBeVisible();
	await expect(page.locator(".ai-node-harness-page:visible")).toHaveCount(0);
	await expect(page.getByText("Refreshing details…", { exact: true })).toHaveCount(0);
	// A tool row opens its Operation detail; an agent.spawn row opens the spawned conversation instead.
	const detail = conversation.getByRole("button", { name: "Open detail", exact: true }).first();
	if (await detail.count()) {
		await detail.click();
		await expect(page.locator(".operation-detail-page, .operation-page, .teammate-conversation-page, .conversation-page").first()).toBeVisible();
	}
}

/** Every Teammate of the workspace is listed, and its editor shows the stored definition. */
export async function checkScenarioTeammates(page: Page, origin: string, sessionId: string, observe: Observe) {
	const sessionPath = `${origin}/sessions/${encodeURIComponent(sessionId)}`;
	const list = await (await page.request.get(`${sessionPath}/teammates`)).json() as TeammateListDTO;
	expect(list.status).toBe("ok");
	if (!list.teammates.length) return;
	await page.getByTitle("Teammates", { exact: true }).click();
	const panel = page.getByLabel("Teammate list");
	await expect(panel).toBeVisible();
	for (const teammate of list.teammates) {
		await panel.getByRole("button", { name: new RegExp(teammate.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).click();
		const read = await (await page.request.get(`${sessionPath}/teammates/${encodeURIComponent(teammate.teammate_id)}`)).json() as TeammateReadDTO;
		if (read.status !== "ok") throw new Error(`Teammate ${teammate.teammate_id} could not be read`);
		await expect(page.locator(".teammate-editor h3")).toHaveText(read.teammate.name);
		await expect(page.getByRole("textbox", { name: /^Name(?:\s|$)/ })).toHaveValue(read.teammate.name);
		await expect(page.getByRole("textbox", { name: /^Description(?:\s|$)/ })).toHaveValue(read.teammate.description);
		await expect(page.getByRole("textbox", { name: /^Prompt(?:\s|$)/ })).toHaveValue(read.teammate.prompt);
	}
	observe({ teammates: list.teammates.map(teammate => teammate.teammate_id) });
}

/**
 * Results the generated work must report, read from the Runs' published outputs. Strict Replay fixes
 * the model's replies, so a broken tool result only shows here.
 */
export async function checkScenarioPublishedResults(page: Page, origin: string, sessionId: string, scenarioId: string, flowRunIds: readonly string[], observe: Observe, asyncDeskFacts?: AsyncDeskFacts) {
	if (scenarioId === "example-1-http-server") {
		// The original Graph family keeps its six restored Runs; the async chapters add one successful
		// Run of each separate verification Graph, checked on its own below.
		const flowRuns = await Promise.all(flowRunIds.map(flowRunId => readScenarioFlow(page, origin, sessionId, flowRunId)));
		const originalGraph = flowRuns[0]?.graph_id;
		const original = flowRunIds.filter((_, index) => flowRuns[index]!.graph_id === originalGraph);
		expect(original, "the restored HTTP story has six Runs").toHaveLength(6);
		const verification = flowRuns.filter(flowRun => flowRun.graph_id !== originalGraph);
		expect(verification.map(flowRun => flowRun.flow_status), "each async verification Graph succeeds once after its blocker clears").toEqual(["succeeded", "succeeded"]);
		expect(new Set(verification.map(flowRun => flowRun.graph_id)).size, "the two verification Runs belong to separate Graphs").toBe(2);
		for (const [index, flowRun] of verification.entries()) {
			const published = flowRun.presentation?.outputs ?? [];
			expect(published, "each verification Run publishes exactly one actual result").toHaveLength(1);
			expect(published[0]!.truncated, "read complete verification evidence").toBe(false);
			expect(published[0]!.text).toContain(index === 0 ? '"stopped_signal": 15' : '"dataset_verified": true');
		}
		const statuses = ["evidence_incomplete", "blocked", "passed", "passed", "passed", "passed"];
		for (const [index, flowRunId] of original.entries()) {
			const flowRun = flowRuns[flowRunIds.indexOf(flowRunId)]!;
			const published = flowRun.presentation?.outputs.filter(output => output.graph_node_id === "emit_evidence_1") ?? [];
			expect(published, "each HTTP Run publishes exactly one actual result").toHaveLength(1);
			expect(published[0]!.truncated, "read complete HTTP evidence").toBe(false);
			const result = JSON.parse(published[0]!.text);
			expect(result.terminal_status).toBe(statuses[index]);
			if (index >= 2) {
				expect(result.static_stdout).toBe("HTTP_STATIC_OK");
				expect(result.verification).toMatchObject({ status: "pass", selected_feature: ["path", "delete", "telemetry", "deeper_verification"][index - 2], client_tests: [9, 11, 13, 13][index - 2], direct_checks: [15, 31, 54, 54][index - 2], failed: 0, exit_code: 0 });
				expect(result.verification.cleanup).toMatchObject({ in_finally: true, reaped: true, child_returncode: 0 });
				expect(result.backlog_completion).toMatchObject({ status: "recorded", remaining_pending_features: ["base", "path", "delete", "telemetry", "deeper_verification"].slice(index) });
			}
		}
		observe({ httpPublishedResults: [...original], httpVerificationRuns: verification.map(flowRun => flowRun.flow_run_id), statuses, completedFeatures: ["base", "path", "delete", "telemetry", "deeper_verification"] });
		return;
	}
	if (scenarioId === "example-4-async-desk") {
		if (!asyncDeskFacts) throw new Error("example-6 requires its live native database and workspace evidence.");
		observe({ asyncDesk: asyncDeskFacts });
		expect(evaluateAsyncDesk(asyncDeskFacts), "async desk independent facts").toEqual([]);
		expect(flowRunIds).toEqual(asyncDeskFacts.recovery.flow_ids);
		return;
	}
	if (scenarioId === "example-3-parallel-audit") {
		// One Run, and its Graph forks into the three named checks; the Run's own records must show them running together.
		expect(flowRunIds, "example-5 starts exactly one Run").toHaveLength(1);
		const flowRun = await readScenarioFlow(page, origin, sessionId, flowRunIds[0]!);
		expect(flowRun.graph.regions?.filter(region => region.kind === "parallel"), "the Graph has its parallel region").toHaveLength(1);
		await checkParallelBehavior(page, origin, sessionId, flowRun, ["consistency", "inventory", "sampling"], observe);
		return;
	}
}
