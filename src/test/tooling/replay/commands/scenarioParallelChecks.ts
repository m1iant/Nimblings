import { expect, type Locator, type Page } from "@playwright/test";
import type { ConversationPageReadDTO, FlowRunPageDTO } from "../../../../server";

/**
 * Parallel-structure acceptance for Scenarios whose Graph forks and joins branches.
 *
 * Two kinds of facts are checked, and neither is a "visited" mark:
 *  - behavior, from the Run's own records: one fork, one join that starts after every started branch
 *    ended, and real tool intervals of different branches that overlap in time;
 *  - the canvas: one parallel box and one box per branch, boxes that contain exactly their nodes, titles
 *    that are readable, and edges that do not cross foreign nodes. The boxes are an overlay (ViewportPortal),
 *    so the node-count assertions of the generic Graph check stay unchanged.
 */

export type RegionFact = Readonly<{
	region_id: string;
	kind: "parallel" | "branch" | "loop";
	title: string;
	node_ids: readonly string[];
	parent_region_id?: string;
	fork_node_id?: string;
	join_node_id?: string;
	exit_node_id?: string;
}>;
export type NodeRunFact = Readonly<{
	graph_node_id: string;
	node_run_id: string;
	status: string;
	started_ms?: number;
	terminal_ms?: number;
}>;
export type ToolIntervalFact = Readonly<{ graph_node_id: string; tool_id: string; started_ms: number; ended_ms: number }>;
export type InputWaitFact = Readonly<{ graph_node_id: string; created_ms: number; answered_ms?: number }>;
export type ParallelRunFacts = Readonly<{
	expectedBranches: readonly string[];
	regions: readonly RegionFact[];
	nodeRuns: readonly NodeRunFact[];
	toolIntervals: readonly ToolIntervalFact[];
	inputWaits: readonly InputWaitFact[];
}>;
export type ParallelRunEvaluation = Readonly<{
	failures: string[];
	observed: {
		branches: string[];
		overlappingBranches: string[][];
		questionOpenWhileOthersRan: boolean;
		joinStartedMs?: number;
		lastBranchEndedMs?: number;
	};
}>;

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;

/** Evaluate one Run's parallel behavior from its records. Pure so the rules can be tested without a browser. */
export function evaluateParallelRun(facts: ParallelRunFacts): ParallelRunEvaluation {
	const failures: string[] = [];
	const parallel = facts.regions.filter((region) => region.kind === "parallel");
	const branches = facts.regions.filter((region) => region.kind === "branch");
	if (parallel.length !== 1) failures.push(`expected exactly 1 parallel region, found ${parallel.length}`);
	if (branches.length !== facts.expectedBranches.length) failures.push(`expected ${facts.expectedBranches.length} branch regions, found ${branches.length}`);
	const titles = branches.map((region) => region.title).sort();
	if (JSON.stringify(titles) !== JSON.stringify([...facts.expectedBranches].sort())) failures.push(`branch titles ${titles.join(",")} do not match ${facts.expectedBranches.join(",")}`);
	const section = parallel[0];
	const owner = new Map<string, string>();
	for (const branch of branches) {
		if (section && branch.parent_region_id !== section.region_id) failures.push(`branch ${branch.title} has parent ${branch.parent_region_id ?? "none"}, not the parallel region`);
		for (const nodeId of branch.node_ids) {
			const other = owner.get(nodeId);
			if (other) failures.push(`branch ${branch.title} shares node ${nodeId} with ${other}`);
			owner.set(nodeId, branch.title);
			if (section && !section.node_ids.includes(nodeId)) failures.push(`branch node ${nodeId} lies outside the parallel region`);
		}
		if (section && (branch.fork_node_id !== section.fork_node_id || branch.join_node_id !== section.join_node_id)) failures.push(`branch ${branch.title} has another fork or join than its parallel region`);
	}
	const forkId = section?.fork_node_id;
	const joinId = section?.join_node_id;
	if (forkId && owner.has(forkId)) failures.push(`fork ${forkId} is inside a branch`);
	if (joinId && owner.has(joinId)) failures.push(`join ${joinId} is inside a branch`);

	const runsOf = (nodeId: string | undefined) => facts.nodeRuns.filter((run) => run.graph_node_id === nodeId);
	if (forkId && runsOf(forkId).filter((run) => run.status === "succeeded").length !== 1 || forkId && runsOf(forkId).length !== 1) failures.push(`fork ${forkId} must run exactly once`);
	if (joinId && (runsOf(joinId).length !== 1 || runsOf(joinId)[0]!.status !== "succeeded")) failures.push(`join ${joinId} must run exactly once and succeed (ran ${runsOf(joinId).length} times)`);
	const started = branches.filter((branch) => branch.node_ids.some((nodeId) => runsOf(nodeId).some((run) => run.started_ms !== undefined)));
	if (started.length !== branches.length) failures.push(`only ${started.length} of ${branches.length} branches started`);
	let lastBranchEndedMs: number | undefined;
	for (const branch of started) {
		for (const nodeId of branch.node_ids) for (const run of runsOf(nodeId)) {
			if (run.terminal_ms === undefined) failures.push(`branch node ${nodeId} never ended`);
			else lastBranchEndedMs = Math.max(lastBranchEndedMs ?? 0, run.terminal_ms);
		}
	}
	const joinStartedMs = runsOf(joinId)[0]?.started_ms;
	if (joinStartedMs !== undefined && lastBranchEndedMs !== undefined && joinStartedMs < lastBranchEndedMs) failures.push(`join started at ${joinStartedMs}, before a started branch ended at ${lastBranchEndedMs}`);

	// Real tool intervals of two different branches overlap: the branches ran at the same time.
	const intervalsByBranch = new Map<string, { start: number; end: number }[]>();
	for (const interval of facts.toolIntervals) {
		const branch = owner.get(interval.graph_node_id);
		if (!branch) continue;
		intervalsByBranch.set(branch, [...(intervalsByBranch.get(branch) ?? []), { start: interval.started_ms, end: interval.ended_ms }]);
	}
	const names = [...intervalsByBranch.keys()].sort();
	const overlappingBranches: string[][] = [];
	for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) {
		if (intervalsByBranch.get(a)!.some((x) => intervalsByBranch.get(b)!.some((y) => overlaps(x, y)))) overlappingBranches.push([a, b]);
	}
	if (overlappingBranches.length === 0) failures.push("no two branches have overlapping real tool intervals; the branches did not run at the same time");

	// The user's questionnaire was open while the other branches' tools were still running.
	let questionOpenWhileOthersRan = false;
	for (const wait of facts.inputWaits) {
		const own = owner.get(wait.graph_node_id);
		if (!own) continue;
		const open = { start: wait.created_ms, end: wait.answered_ms ?? Number.POSITIVE_INFINITY };
		const others = names.filter((name) => name !== own);
		const everyOtherRunning = others.length > 0 && others.every((name) => intervalsByBranch.get(name)!.some((interval) => overlaps(open, interval)));
		if (everyOtherRunning) questionOpenWhileOthersRan = true;
	}
	if (facts.inputWaits.length > 0 && !questionOpenWhileOthersRan) failures.push("the questionnaire was never open while every other branch was running a tool");
	if (facts.inputWaits.length === 0) failures.push("no questionnaire was recorded for a branch");
	return { failures, observed: { branches: names, overlappingBranches, questionOpenWhileOthersRan, joinStartedMs, lastBranchEndedMs } };
}

export type Box = Readonly<{ left: number; top: number; right: number; bottom: number }>;
export const boxContains = (outer: Box, inner: Box, slack = 1) =>
	inner.left >= outer.left - slack && inner.top >= outer.top - slack && inner.right <= outer.right + slack && inner.bottom <= outer.bottom + slack;
export const boxesOverlap = (a: Box, b: Box, slack = 0) =>
	Math.min(a.right, b.right) - Math.max(a.left, b.left) > slack && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > slack;
/** Any sampled point of a path strictly inside the box (shrunk by `inset` so touching an outline does not count). */
export const pathHitsBox = (points: readonly { x: number; y: number }[], box: Box, inset = 2) =>
	points.some((point) => point.x > box.left + inset && point.x < box.right - inset && point.y > box.top + inset && point.y < box.bottom - inset);

const ms = (value: string | undefined) => (value ? Date.parse(value) : undefined);

/** Read the Run's own records (NodeRuns, tool Operations of each branch's conversation, input requests). */
export async function readParallelRunFacts(page: Page, origin: string, sessionId: string, flowRun: FlowRunPageDTO, expectedBranches: readonly string[]): Promise<ParallelRunFacts> {
	const session = `${origin}/sessions/${encodeURIComponent(sessionId)}`;
	const nodeRuns: NodeRunFact[] = flowRun.nodes.map((run) => ({
		graph_node_id: run.graph_node_id, node_run_id: run.node_run_id, status: run.status,
		started_ms: ms(run.started_at), terminal_ms: ms(run.terminal_at),
	}));
	const toolIntervals: ToolIntervalFact[] = [];
	for (const run of flowRun.nodes) {
		const conversationId = run.ai_node_runtime?.conversation_id ?? run.ai_node_interaction?.conversation_id;
		if (!conversationId) continue;
		let before: number | undefined;
		do {
			const query = before === undefined ? "paging=actual" : `paging=actual&before_turn_ordinal=${before}`;
			const response = await page.request.get(`${session}/conversations/${encodeURIComponent(conversationId)}?${query}`);
			expect(response.ok(), "branch conversation page").toBe(true);
			const body = (await response.json()) as ConversationPageReadDTO;
			if (body.status !== "ok" || body.kind !== "conversation") throw new Error("A branch Conversation page is unavailable.");
			for (const turn of body.recent_turns) for (const item of turn.items) {
				const operation = item.tool?.operation;
				const startedAt = ms(operation?.started_at);
				const endedAt = ms(operation?.terminal_at);
				if (item.tool && startedAt !== undefined && endedAt !== undefined) toolIntervals.push({ graph_node_id: run.graph_node_id, tool_id: item.tool.tool_id, started_ms: startedAt, ended_ms: endedAt });
			}
			before = body.has_older_turns ? body.next_before_turn_ordinal : undefined;
		} while (before !== undefined);
	}
	return {
		expectedBranches,
		regions: (flowRun.graph.regions ?? []) as RegionFact[],
		nodeRuns,
		toolIntervals: toolIntervals.filter((interval) => interval.tool_id !== "tool:user.input_request"),
		// The questionnaire is open from the user.input_request call until its answer ends the call.
		inputWaits: toolIntervals.filter((interval) => interval.tool_id === "tool:user.input_request")
			.map((interval) => ({ graph_node_id: interval.graph_node_id, created_ms: interval.started_ms, answered_ms: interval.ended_ms })),
	};
}

async function rect(locator: Locator): Promise<Box> {
	return locator.evaluate((element) => {
		const box = element.getBoundingClientRect();
		return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
	});
}

/** The canvas of a parallel Graph: boxes, titles and edges. Call with the Run's Graph page open and fitted. */
export async function checkParallelCanvas(page: Page, graphPage: Locator, flowRun: FlowRunPageDTO, observe: (value: unknown) => void) {
	const regions = (flowRun.graph.regions ?? []).filter((region) => region.kind !== "loop");
	const parallel = regions.filter((region) => region.kind === "parallel");
	const branches = regions.filter((region) => region.kind === "branch");
	await expect(graphPage.locator('.graph-region[data-region-kind="parallel"]'), "one parallel box").toHaveCount(parallel.length);
	await expect(graphPage.locator('.graph-region[data-region-kind="branch"]'), "one box per branch").toHaveCount(branches.length);
	const nodeBox = async (nodeId: string) => rect(graphPage.locator(`.react-flow__node[data-id=${JSON.stringify(nodeId)}]`));
	const regionBox = async (regionId: string) => rect(graphPage.locator(`.graph-region[data-region-id=${JSON.stringify(regionId)}]`));
	const problems: string[] = [];
	const branchBoxes = new Map<string, Box>();
	for (const section of parallel) {
		const outer = await regionBox(section.region_id);
		for (const nodeId of section.node_ids) if (!boxContains(outer, await nodeBox(nodeId), 2)) problems.push(`node ${nodeId} is outside the parallel box`);
	}
	for (const branch of branches) {
		const box = await regionBox(branch.region_id);
		branchBoxes.set(branch.region_id, box);
		const parent = parallel.find((section) => section.region_id === branch.parent_region_id);
		if (!parent) problems.push(`branch ${branch.title} has no parallel box`);
		else if (!boxContains(await regionBox(parent.region_id), box, 2)) problems.push(`branch ${branch.title} box leaves the parallel box`);
		for (const nodeId of branch.node_ids) if (!boxContains(box, await nodeBox(nodeId), 2)) problems.push(`branch ${branch.title} box does not contain ${nodeId}`);
		// Titles are readable: the text is shown whole, sits inside its box, and is not clipped.
		const title = graphPage.locator(`.graph-region-title[data-region-id=${JSON.stringify(branch.region_id)}]`);
		await expect(title, `title of branch ${branch.title}`).toBeVisible();
		await expect(title).toHaveText(branch.title);
		const clipped = await title.evaluate((element) => element.scrollWidth > element.clientWidth + 1);
		if (clipped) problems.push(`title of branch ${branch.title} is clipped`);
		if (!boxContains(box, await rect(title), 2)) problems.push(`title of branch ${branch.title} sits outside its box`);
	}
	for (const section of parallel) {
		const title = graphPage.locator(`.graph-region-title[data-region-id=${JSON.stringify(section.region_id)}]`);
		await expect(title, "parallel title").toBeVisible();
		// docs/graph-canvas.md:45: the separate decorative icon precedes the DTO title.
		await expect(title.locator(":scope > .graph-region-icon[aria-hidden=true]")).toHaveText("∥");
		await expect(title).toHaveText(`∥${section.title}`);
	}
	const ids = [...branchBoxes.keys()];
	for (const [i, a] of ids.entries()) for (const b of ids.slice(i + 1)) if (boxesOverlap(branchBoxes.get(a)!, branchBoxes.get(b)!)) problems.push(`branch boxes ${a} and ${b} overlap`);
	// Fork and join stand outside every branch box.
	for (const section of parallel) for (const nodeId of [section.fork_node_id, section.join_node_id]) {
		if (!nodeId) continue;
		const box = await nodeBox(nodeId);
		for (const [id, branchBox] of branchBoxes) if (boxesOverlap(box, branchBox, 1)) problems.push(`${nodeId} overlaps branch box ${id}`);
	}
	// No edge runs through a node that is not one of its ends.
	const nodes = flowRun.graph.nodes.map((node) => node.graph_node_id);
	const nodeBoxes = new Map<string, Box>();
	for (const nodeId of nodes) nodeBoxes.set(nodeId, await nodeBox(nodeId));
	const inRegion = new Set(parallel.flatMap((section) => section.node_ids));
	let edgesChecked = 0;
	for (const edge of flowRun.graph.edges) {
		if (!inRegion.has(edge.from_node_id) || !inRegion.has(edge.to_node_id)) continue;
		const path = graphPage.locator(`.react-flow__edge[data-id=${JSON.stringify(edge.edge_id)}] path.react-flow__edge-path`).first();
		if (!(await path.count())) { problems.push(`edge ${edge.edge_id} is not drawn`); continue; }
		const points = await path.evaluate((element) => {
			const svg = element as SVGPathElement;
			const matrix = svg.getScreenCTM();
			const length = svg.getTotalLength();
			const samples: { x: number; y: number }[] = [];
			for (let at = 0; at <= length; at += Math.max(4, length / 60)) {
				const point = svg.getPointAtLength(at);
				samples.push(matrix ? { x: point.x * matrix.a + point.y * matrix.c + matrix.e, y: point.x * matrix.b + point.y * matrix.d + matrix.f } : { x: point.x, y: point.y });
			}
			return samples;
		});
		edgesChecked++;
		for (const [nodeId, box] of nodeBoxes) {
			if (nodeId === edge.from_node_id || nodeId === edge.to_node_id) continue;
			if (pathHitsBox(points, box, 3)) problems.push(`edge ${edge.edge_id} runs through node ${nodeId}`);
		}
	}
	expect(problems, "parallel canvas layout").toEqual([]);
	observe({ parallelCanvas: { parallel: parallel.length, branches: branches.map((branch) => branch.title), edgesChecked } });
}

/** Both viewports' overflow is measured by the generic `measure`; this keeps the Run's behavioral result next to it. */
export async function checkParallelBehavior(page: Page, origin: string, sessionId: string, flowRun: FlowRunPageDTO, expectedBranches: readonly string[], observe: (value: unknown) => void) {
	const facts = await readParallelRunFacts(page, origin, sessionId, flowRun, expectedBranches);
	const evaluation = evaluateParallelRun(facts);
	expect(evaluation.failures, "parallel Run behavior").toEqual([]);
	observe({ parallelBehavior: evaluation.observed });
}

/** What each branch is doing at one instant: the tools of its conversation that are still running. */
export type BranchLiveFact = Readonly<{ branch: string; runningTools: readonly string[] }>;

/**
 * The moment the screenshot is meant to show: at least two branches are inside a running Shell command
 * and a different branch has the user's question open, so the waiting branch does not hold the others back.
 */
export function isParallelLiveMoment(branches: readonly BranchLiveFact[]): boolean {
	const shells = branches.filter((branch) => branch.runningTools.includes("tool:shell.exec"));
	const asking = branches.filter((branch) => branch.runningTools.includes("tool:user.input_request"));
	return shells.length >= 2 && asking.length === 1 && !shells.some((branch) => branch.branch === asking[0]!.branch);
}

/** Poll the live Run until the branches are in that state; fail with what was seen if they never are. */
export async function assertParallelRunLive(page: Page, origin: string, sessionId: string, flowRunId: string, observe: (value: unknown) => void, timeoutMs = 30_000) {
	const session = `${origin}/sessions/${encodeURIComponent(sessionId)}`;
	const deadline = Date.now() + timeoutMs;
	let last: BranchLiveFact[] = [];
	while (Date.now() < deadline) {
		const flowRun = (await (await page.request.get(`${session}/flow-runs/${encodeURIComponent(flowRunId)}`)).json()) as FlowRunPageDTO;
		const branches = (flowRun.graph.regions ?? []).filter((region) => region.kind === "branch");
		const facts: BranchLiveFact[] = [];
		for (const branch of branches) {
			const runningTools: string[] = [];
			for (const run of flowRun.nodes.filter((node) => branch.node_ids.includes(node.graph_node_id))) {
				const conversationId = run.ai_node_runtime?.conversation_id ?? run.ai_node_interaction?.conversation_id;
				if (!conversationId) continue;
				const response = await page.request.get(`${session}/conversations/${encodeURIComponent(conversationId)}?paging=actual`);
				if (!response.ok()) continue;
				const body = (await response.json()) as ConversationPageReadDTO;
				if (body.status !== "ok" || body.kind !== "conversation") continue;
				for (const turn of body.recent_turns) for (const item of turn.items) {
					if (item.tool && (item.tool.operation_status === "running" || item.tool.operation_status === "starting")) runningTools.push(item.tool.tool_id);
				}
			}
			facts.push({ branch: branch.title, runningTools });
		}
		last = facts;
		if (isParallelLiveMoment(facts)) { observe({ parallelLive: facts }); return; }
		await page.waitForTimeout(200);
	}
	throw new Error(`The branches never ran side by side (two in a Shell command while one asks the user): ${JSON.stringify(last)}`);
}
