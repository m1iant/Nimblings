import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import {
	baseUrl,
	FLOW_RUN_ID,
	GRAPH_ID,
	registerWebUiHarnessLifecycle,
	resetInteractionFixtureState,
	SESSION_ID,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();

type VisualNode = {
	graph_node_id: string;
	node_kind: string;
	label: string;
	purpose?: string;
	shape: string;
	target_ref: Record<string, unknown>;
	scope_refs: unknown[];
	runtime?: Record<string, unknown>;
	subgraph_origin?: Record<string, unknown>;
	subgraph_boundary?: Record<string, unknown>;
};

type VisualEdge = {
	edge_id: string;
	from_node_id: string;
	to_node_id: string;
	kind: string;
	label?: string;
};

type LayoutNode = {
	graph_node_id: string;
	x: number;
	y: number;
	width: number;
	height: number;
};

type FlowRunBody = {
	flow_run_id?: string;
	graph_version_id?: string;
	graph: {
		nodes: VisualNode[];
		edges: VisualEdge[];
		layout: { nodes: LayoutNode[]; edges: unknown[]; width: number; height: number };
		regions?: unknown[];
	};
	nodes: Record<string, unknown>[];
	variables?: Record<string, unknown>[];
	flow_status: string;
	terminal_at?: string;
};

async function patchSubgraphSession(page: Page) {
	await page.route(`**/sessions/${SESSION_ID}`, async (route) => {
		const url = route.request().url();
		if (!url.endsWith(`/sessions/${SESSION_ID}`) && !url.includes(`/sessions/${SESSION_ID}?`)) {
			await route.continue();
			return;
		}
		const response = await route.fetch();
		const body = (await response.json()) as {
			graphs?: Array<Record<string, unknown>>;
		};
		const graphs = body.graphs ?? [];
		const watch = (text: string, state: "current" | "initial" = "current") => ({
			state,
			preview: { text, truncated: false, total_chars: text.length, total_lines: 1, omitted_chars: 0, max_chars: 120 },
		});
		const parentGraph = graphs.find((g) => g.graph_id === GRAPH_ID);
		if (parentGraph) {
			parentGraph.variables = [
				{ name: "release_id", type: "string", watch_value: watch("rel-42") },
				{ name: "sg__review_1__ticket", type: "string", watch_value: watch("SEC-101") },
				{ name: "sg__review_1__attempt", type: "number", watch_value: watch("2") },
			];
		}
		if (!graphs.some((g) => g.graph_id === "graph_code_review")) {
			graphs.push({
				graph_id: "graph_code_review",
				name: "Code Review",
				selected_graph_version_id: "snap_review_v3",
				revision_ordinal: 3,
				variables: [
					{ name: "ticket", type: "string", watch_value: { state: "unset" } },
					{ name: "attempt", type: "number", watch_value: watch("0", "initial") },
				],
			});
		}
		body.graphs = graphs;
		await route.fulfill({ response, json: body });
	});
}

async function patchSubgraphFlowRun(page: Page) {
	await page.route(`**/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}`, async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as FlowRunBody & {
			presentation?: { visits?: unknown[]; input_requests?: unknown[]; blocked_ai_nodes?: unknown[] };
		};
		const ref = body.graph.nodes[0]?.target_ref ?? {
			kind: "graph_node",
			session_id: SESSION_ID,
			graph_id: GRAPH_ID,
			graph_node_id: "start_1",
		};
		const enterId = "sg__review_1__enter";
		const checkId = "sg__review_1__check_1";
		const exitId = "sg__review_1__exit";
		body.graph.nodes = [
			{
				graph_node_id: "start_1",
				node_kind: "StartNode",
				label: "Start",
				shape: "rounded",
				target_ref: { ...ref, graph_node_id: "start_1" },
				scope_refs: [],
				runtime: { execution_state: "completed", status: "succeeded", visit_count: 1 },
			},
			{
				graph_node_id: enterId,
				node_kind: "SubgraphEnter",
				label: "Enter review_1",
				shape: "rectangle",
				target_ref: { ...ref, graph_node_id: enterId },
				scope_refs: [],
				runtime: { execution_state: "completed", status: "succeeded", visit_count: 1 },
				subgraph_boundary: {
					role: "enter",
					call_site_id: "review_1",
					call_path: ["review_1"],
					target_graph_id: "graph_code_review",
					target_graph_name: "Code Review",
					target_preview_id: "gpv_review_v3",
					target_snapshot_id: "snap_review_v3",
					target_variables: [
						{ local_name: "ticket", storage_name: "sg__review_1__ticket", type: "string" },
						{ local_name: "attempt", storage_name: "sg__review_1__attempt", type: "number" },
					],
				},
			},
			{
				graph_node_id: checkId,
				node_kind: "AINode",
				label: "Security Check",
				shape: "rectangle",
				target_ref: { ...ref, graph_node_id: checkId },
				scope_refs: [],
				runtime: {
					execution_state: "ran",
					status: "waiting_input",
					current: true,
					started: true,
					needs_user_input: true,
					visit_count: 1,
				},
				subgraph_origin: {
					call_site_id: "review_1",
					call_path: ["review_1"],
					source_graph_id: "graph_code_review",
					source_graph_name: "Code Review",
					source_preview_id: "gpv_review_v3",
					source_snapshot_id: "snap_review_v3",
					source_node_id: "check_1",
				},
			},
			{
				graph_node_id: exitId,
				node_kind: "SubgraphExit",
				label: "Exit review_1",
				shape: "rectangle",
				target_ref: { ...ref, graph_node_id: exitId },
				scope_refs: [],
				subgraph_boundary: {
					role: "exit",
					call_site_id: "review_1",
					call_path: ["review_1"],
					target_graph_id: "graph_code_review",
					target_graph_name: "Code Review",
					target_preview_id: "gpv_review_v3",
					target_snapshot_id: "snap_review_v3",
				},
			},
			{
				graph_node_id: "end_1",
				node_kind: "EndNode",
				label: "End",
				shape: "rounded",
				target_ref: { ...ref, graph_node_id: "end_1" },
				scope_refs: [],
			},
		];
		body.graph.edges = [
			{ edge_id: "e1", from_node_id: "start_1", to_node_id: enterId, kind: "normal" },
			{ edge_id: "e2", from_node_id: enterId, to_node_id: checkId, kind: "normal" },
			{ edge_id: "e3", from_node_id: checkId, to_node_id: exitId, kind: "normal" },
			{ edge_id: "e4", from_node_id: exitId, to_node_id: "end_1", kind: "normal" },
		];
		body.graph.layout = {
			width: 800,
			height: 460,
			nodes: [
				{ graph_node_id: "start_1", x: 100, y: 40, width: 140, height: 56 },
				{ graph_node_id: enterId, x: 100, y: 130, width: 220, height: 84 },
				{ graph_node_id: checkId, x: 100, y: 240, width: 220, height: 84 },
				{ graph_node_id: exitId, x: 100, y: 340, width: 220, height: 84 },
				{ graph_node_id: "end_1", x: 100, y: 430, width: 140, height: 56 },
			],
			edges: [],
		};
		body.graph.regions = [];
		body.flow_status = "waiting_input";
		body.terminal_at = undefined;
		body.variables = [
			{
				flow_run_id: body.flow_run_id,
				graph_version_id: body.graph_version_id,
				variable_name: "sg__review_1__ticket",
				variable_type: "string",
				has_initial: false,
				is_set: true,
				has_value: true,
				value_kind: "string",
				value_preview: { text: '"SEC-101"', truncated: false, total_chars: 9, total_lines: 1, omitted_chars: 0, max_chars: 100 },
			},
			{
				flow_run_id: body.flow_run_id,
				graph_version_id: body.graph_version_id,
				variable_name: "sg__review_1__attempt",
				variable_type: "number",
				has_initial: false,
				is_set: true,
				has_value: true,
				value_kind: "number",
				value_preview: { text: "2", truncated: false, total_chars: 1, total_lines: 1, omitted_chars: 0, max_chars: 100 },
			},
		];
		const t0 = Date.parse("2026-11-10T10:00:00.000Z");
		const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();
		body.nodes = [
			{
				node_run_id: "nr_start_1",
				graph_node_id: "start_1",
				attempt: 1,
				status: "succeeded",
				execution_state: "completed",
				has_error: false,
				created_at: iso(0),
				started_at: iso(0),
				terminal_at: iso(1),
				pending_ai_node_user_message_count: 0,
			},
			{
				node_run_id: "nr_enter_1",
				graph_node_id: enterId,
				attempt: 1,
				status: "succeeded",
				execution_state: "completed",
				has_error: false,
				created_at: iso(1),
				started_at: iso(1),
				terminal_at: iso(2),
				pending_ai_node_user_message_count: 0,
			},
			{
				node_run_id: "nr_check_1",
				graph_node_id: checkId,
				attempt: 1,
				status: "waiting_input",
				execution_state: "ran",
				has_error: false,
				created_at: iso(2),
				started_at: iso(2),
				pending_ai_node_user_message_count: 0,
			},
		];
		body.presentation = {
			...(body.presentation ?? {}),
			visits: [
				{
					visit_id: "v_enter_1",
					graph_node_id: enterId,
					visit_no: 1,
					label: "Enter review_1",
					node_kind: "TypeScriptNode",
					status: "succeeded",
					execution_state: "completed",
					started_at: iso(1),
					summary: "",
					attempts: [{ ...body.nodes[1], cause: "arrival", summary: "", symbol: "done", detail_line: "" }],
				},
				{
					visit_id: "v_check_1",
					graph_node_id: checkId,
					visit_no: 1,
					label: "Security Check",
					node_kind: "AINode",
					status: "waiting_input",
					execution_state: "ran",
					started_at: iso(2),
					needs_user_input: true,
					summary: "",
					attempts: [{ ...body.nodes[2], cause: "arrival", summary: "", symbol: "waiting", detail_line: "Waiting for approver" }],
				},
			],
		};
		await route.fulfill({ response, json: body });
	});
}

async function openGraph(page: Page) {
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await expect(page.locator(".react-flow__node").first()).toBeVisible();
}

test("renders folded GraphCall card with waiting_input halo, drills in with breadcrumbs, highlights Level-1 subgraph with scoped variables, supports cross-level Find, and collapses Timeline subgraph groups", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await patchSubgraphSession(page);
	await patchSubgraphFlowRun(page);
	await page.setViewportSize({ width: 1360, height: 880 });
	await openGraph(page);

	// 1. Default view folds expanded subgraph nodes into a single GraphCall card with waiting_input halo.
	const card = page.locator('.react-flow__node[data-id="subgraph_card:review_1"] .graph-node');
	await expect(card).toBeVisible();
	await expect(card).toHaveAttribute("data-node-kind", "GraphCall");
	await expect(card).toHaveAttribute("data-needs-user", "true");
	await expect(card.locator(".graph-running-halo")).toHaveAttribute("data-tone", "input");
	await expect(card).toContainText("review_1");
	await expect(card).toContainText("Code Review");

	// Inner node is hidden while folded.
	await expect(page.locator('.react-flow__node[data-id="sg__review_1__check_1"]')).toHaveCount(0);

	// 2. Click folded card -> inspector shows Subgraph metadata + blocked reason + Drill / Expand buttons,
	//    AND left sidebar Level-1 Code Review graph highlights in Subgraph state with restored scoped variables!
	await card.click();
	const inspector = page.locator(".graph-subgraph-summary-box");
	await expect(inspector).toBeVisible();
	await expect(inspector).toContainText("Code Review");
	await expect(inspector).toContainText("gpv_review_v3");
	await expect(inspector).toContainText("Waiting for user input at check_1");

	const sidebarSubgraph = page.locator(".tree-row", {
		has: page.locator('[data-tree-item-id="graph:graph_code_review"]'),
	});
	await expect(sidebarSubgraph).toHaveAttribute("data-subgraph-active", "true");
	await expect(sidebarSubgraph).toContainText("Subgraph");
	await expect(sidebarSubgraph).toContainText("via review_1");
	const ticketRow = page.locator(".tree-row", {
		has: page.locator('[data-tree-item-id="graph:graph_code_review:subgraph-var:review_1:ticket"]'),
	});
	const attemptRow = page.locator(".tree-row", {
		has: page.locator('[data-tree-item-id="graph:graph_code_review:subgraph-var:review_1:attempt"]'),
	});
	await expect(ticketRow).toContainText("ticket");
	await expect(ticketRow).toContainText("SEC-101");
	await expect(attemptRow).toContainText("attempt");
	await expect(attemptRow).toContainText("2");
	// Parent graph never leaks sg__* scoped variables
	await expect(page.locator(`[data-tree-item-id="graph:${GRAPH_ID}:variable:sg__review_1__ticket"]`)).toHaveCount(0);

	// 3. Cross-level "Find a node…" from root locates inner node and auto-drills into review_1 with Visit #1 pill!
	const findInput = page.getByLabel("Find a node");
	await findInput.fill("Security Check");
	await findInput.press("Enter");
	const breadcrumbs = page.locator(".graph-subgraph-breadcrumbs");
	await expect(breadcrumbs).toBeVisible();
	await expect(breadcrumbs).toContainText("review_1 (Code Review)");
	await expect(breadcrumbs.locator(".graph-subgraph-visit-pill")).toContainText("Visit #1");
	const innerNode = page.locator('.react-flow__node[data-id="sg__review_1__check_1"] .graph-node');
	await expect(innerNode).toBeVisible();

	// 4. Select inner node -> anti-mis-edit read-only notice points to source subgraph & graph.update.
	await innerNode.click();
	const readonlyNotice = page.locator(".graph-subgraph-readonly-notice");
	await expect(readonlyNotice).toBeVisible();
	await expect(readonlyNotice).toContainText("From subgraph Code Review");
	await expect(readonlyNotice).toContainText("check_1");
	await expect(readonlyNotice).toContainText("graph.update");

	// 5. Return to Root via breadcrumb, then toggle "Expand inline" to reveal inner nodes in-place.
	await breadcrumbs.getByRole("button", { name: "Root" }).click();
	await expect(card).toBeVisible();
	await breadcrumbs.getByRole("button", { name: "Expand inline" }).click();
	await expect(page.locator('.react-flow__node[data-id="sg__review_1__check_1"]')).toBeVisible();
	await expect(page.locator('.react-flow__node[data-id="subgraph_card:review_1"]')).toHaveCount(0);
	await breadcrumbs.getByRole("button", { name: "Collapse subgraphs" }).click();
	await expect(card).toBeVisible();

	// 6. Open FlowRun Timeline -> verify collapsible Subgraph group + rollup capsule + Collapse all / Errors & Waits!
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	const subgraphGroup = page.locator('.flow-chart-group[data-group-kind="subgraph"]').first();
	await expect(subgraphGroup).toBeVisible();
	await expect(subgraphGroup).toContainText("Code Review");
	await expect(page.locator(".flow-chart-body")).toContainText("Security Check");
	// Clicking Collapse all folds the subgraph group and switches button to Expand all; clicking Expand all restores it!
	await page.locator(".flow-chart-btn").filter({ hasText: "Collapse all" }).click();
	await expect(subgraphGroup).toHaveAttribute("data-collapsed", "true");
	await expect(subgraphGroup.locator(".flow-chart-rollup")).toBeVisible();
	await expect(page.locator(".flow-chart-body")).not.toContainText("Security Check");
	await page.locator(".flow-chart-btn").filter({ hasText: "Expand all" }).click();
	await expect(subgraphGroup).toHaveAttribute("data-collapsed", "false");
	await expect(page.locator(".flow-chart-body")).toContainText("Security Check");
	// Toggle via row chevron, then clicking Errors & Waits expands the waiting subgraph back open!
	await subgraphGroup.locator(".flow-chart-group-toggle").click();
	await expect(subgraphGroup).toHaveAttribute("data-collapsed", "true");
	await page.locator(".flow-chart-btn").filter({ hasText: "Errors & Waits" }).click();
	await expect(subgraphGroup).toHaveAttribute("data-collapsed", "false");
	await expect(page.locator(".flow-chart-body")).toContainText("Security Check");
});
