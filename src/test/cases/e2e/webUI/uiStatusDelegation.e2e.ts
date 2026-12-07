import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import {
	baseUrl,
	AI_NODE_RUN_ID,
	EVIDENCE_DIR,
	FLOW_RUN_ID,
	GRAPH_ID,
	GRAPH_VERSION_ID,
	publishTargetUpdated,
	registerWebUiHarnessLifecycle,
	resetInteractionFixtureState,
	ROOT_ELEMENT_ID,
	SESSION_ID,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();

const CAPTAIN_CONVERSATION_ID = "conversation_captain";
const AGENT_CONV = "conversation_agent";
const HIDDEN_CONV = "conversation_hidden_e2e";
const DEVELOPER_CONV = "conversation_developer_e2e";
const HIDDEN_TEAMMATE = "teammate_hidden";
const DEVELOPER_TEAMMATE = "developer";
const READ_OP = "tool_invocation_read_e2e";
const SPAWN_TEAMMATE_OP = "tool_invocation_spawn_teammate_e2e";
const SPAWN_AGENT_OP = "tool_invocation_spawn_agent_e2e";
const FILE_PATH = "tools/industry_scope_flow.py";
const FILE_TEXT = Array.from({ length: 185 }, (_, index) => `line ${index + 1} of the industry scope flow`).join("\n");
const TASK = "Perform a read-only review. Do not edit files or run validation or builds that generate files.";
const AT = "2026-10-19T00:00:03.000Z";
const DELIVERED_AT = "2026-10-19T00:02:12.000Z";
// Live state the shaped routes read at request time, so a test can move the Hidden persona
// from running to completed and end the Graph's Run without re-installing the routes.
let hiddenStatus = "completed";
let flowRunFinished = false;
const queueRequests = new WeakMap<Page, string[]>();
test.afterEach(async ({ page }) => {
	// A finished ordinary child has no manageable owner; do not hide such requests with fixture routes.
	expect(queueRequests.get(page) ?? []).not.toContain(`conversation:${AGENT_CONV}`);
});

function operation(id: string, toolId: string, title: string, target: string) {
	return {
		view_boundary: { kind: "current_latest" }, operation_id: id, operation_kind: "tool", tool_id: toolId,
		operation_status: "finished", outcome: "success", title, summary: "Tool invocation completed successfully.",
		compact_target: target, target_ref: { kind: "operation", session_id: SESSION_ID, operation_id: id },
		provenance_refs: [], created_at: "2026-10-19T00:00:00.000Z", started_at: "2026-10-19T00:00:00.000Z", updated_at: AT, terminal_at: AT,
	};
}

function toolPair(conversationId: string, turnId: string, ordinal: number, op: ReturnType<typeof operation>, extra: Record<string, unknown>) {
	const tool = {
		tool_invocation_id: op.operation_id, tool_id: op.tool_id, detail_availability: "available", operation_status: "finished", outcome: "success",
		terminal_at: op.terminal_at, operation: op, operation_ref: { kind: "operation", session_id: SESSION_ID, operation_id: op.operation_id }, ...extra,
	};
	return [
		{ item_id: `item_${op.operation_id}_call`, conversation_id: conversationId, item_ordinal: ordinal, item_kind: "tool_call", producer_turn_id: turnId, body: { kind: "none" }, artifact_refs: [], tool, created_at: op.created_at },
		{ item_id: `item_${op.operation_id}_result`, conversation_id: conversationId, item_ordinal: ordinal + 1, item_kind: "tool_result", producer_turn_id: turnId, body: { kind: "none" }, artifact_refs: [], tool, created_at: op.terminal_at },
	];
}

type Delegation = { parent_turn_id: string; parent_conversation_id: string; parent_actor_kind: "captain" | "teammate" | "ordinary" | "nimbling"; parent_teammate_id?: string; parent_label: string; spawn_operation_id: string; result_returned_at?: string };
const fromCaptain: Delegation = { parent_turn_id: "turn_captain_e2e", parent_conversation_id: CAPTAIN_CONVERSATION_ID, parent_actor_kind: "captain", parent_label: "Captain agent", spawn_operation_id: "tool_invocation_spawn_from_captain_e2e", result_returned_at: AT };
const fromHidden: Delegation = { parent_turn_id: "turn_hidden_1", parent_conversation_id: HIDDEN_CONV, parent_actor_kind: "teammate", parent_teammate_id: HIDDEN_TEAMMATE, parent_label: HIDDEN_TEAMMATE, spawn_operation_id: SPAWN_TEAMMATE_OP, result_returned_at: AT };

/** A Teammate or finished-Agent conversation page built from the harness Agent page: same turn shapes, new identity. */
async function shapedConversation(route: Parameters<Parameters<Page["route"]>[1]>[0], conversationId: string, owner: Record<string, unknown>, delegation: Delegation,
	extra?: (body: { recent_turns: Array<{ turn_id: string; items: unknown[] }>; conversation: Record<string, unknown> }) => void) {
	const response = await route.fetch({ url: route.request().url().replace(conversationId, AGENT_CONV) });
	const body = JSON.parse((await response.text()).replaceAll(AGENT_CONV, conversationId));
	if (body.status === "ok") {
		body.title = ""; body.conversation.title = ""; body.conversation.owner = owner;
		delete body.conversation.graph_ai_node_target; delete body.room; // not in a node
		for (const turn of body.recent_turns) {
			turn.status = "completed"; turn.terminal_at = AT; turn.delegation = delegation; turn.actor = owner;
			delete turn.node_run_id; delete turn.node_ref; delete turn.active_model_call_id;
		}
		body.pending_input_requests = []; body.queued_inputs = []; body.pending_agent_messages = [];
		extra?.(body);
	}
	await route.fulfill({ response, json: body });
}

/** Shapes the harness DTOs: statuses in the tree, tool rows and two spawns in the Hidden persona's page, a finished ordinary child. */
async function installRoutes(page: Page) {
	fromHidden.result_returned_at = DELIVERED_AT;
	const scopes: string[] = [];
	queueRequests.set(page, scopes);
	page.on("request", request => {
		const url = new URL(request.url());
		if (url.pathname === `/sessions/${SESSION_ID}/queue`) scopes.push(url.searchParams.get("queue_scope") ?? "");
	});
	resetInteractionFixtureState();
	hiddenStatus = "completed";
	flowRunFinished = false;
	const agentPage = await (await page.request.get(`${baseUrl}/sessions/${SESSION_ID}/conversations/${AGENT_CONV}`)).json();
	const agentTurnId: string = agentPage.recent_turns[0].turn_id;
	await page.route(`**/sessions/${SESSION_ID}`, async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		if (flowRunFinished && body.status === "ok") {
			body.active_flow_runs = []; body.active_flow_run_ids = [];
			for (const graph of body.graphs) if (graph.graph_id === GRAPH_ID)
				graph.latest_flow_run = { flow_run_id: FLOW_RUN_ID, graph_id: GRAPH_ID, graph_version_id: GRAPH_VERSION_ID, status: "succeeded", needs_recovery: false, created_at: AT, started_at: AT };
		}
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		for (const node of body.nodes) {
			if (node.kind === "captain_agent") {
				node.status = "waiting_agent";
				node.related_refs = [{ kind: "conversation_turn", session_id: SESSION_ID, conversation_id: CAPTAIN_CONVERSATION_ID, turn_id: "turn_captain_e2e" }];
			}
			if (flowRunFinished && node.kind === "flow_run" && node.target_ref?.flow_run_id === FLOW_RUN_ID) { node.status = "succeeded"; delete node.badge; }
			if (node.element_id === "element_hidden_teammate") {
				node.status = hiddenStatus;
				node.page_ref = { page_kind: "teammate", element_id: node.element_id, target_ref: node.target_ref };
				node.related_refs = [{ kind: "conversation_turn", session_id: SESSION_ID, conversation_id: HIDDEN_CONV, turn_id: "turn_hidden_1" }];
			}
		}
		const developerRef = { kind: "teammate", session_id: SESSION_ID, teammate_id: DEVELOPER_TEAMMATE };
		body.nodes.push({ element_id: "element_developer_teammate", kind: "teammate", label: "Developer", status: "failed", target_ref: developerRef,
			page_ref: { page_kind: "teammate", element_id: "element_developer_teammate", target_ref: developerRef },
			related_refs: [{ kind: "conversation_turn", session_id: SESSION_ID, conversation_id: DEVELOPER_CONV, turn_id: "turn_developer_1" }] });
		await route.fulfill({ response, json: body });
	});
	for (const [id, childConversation, childTurn, teammate] of [[SPAWN_TEAMMATE_OP, DEVELOPER_CONV, "turn_developer_1", DEVELOPER_TEAMMATE], [SPAWN_AGENT_OP, AGENT_CONV, agentTurnId, undefined]] as const) {
		await page.route(`**/sessions/${SESSION_ID}/operations/${id}*`, route => route.fulfill({ json: {
			status: "ok", session_id: SESSION_ID, view_boundary: { kind: "current_latest" }, operation: operation(id, "tool:agent.spawn", "Agent", TASK), title: "Agent task", detail_kind: "agent",
			view: { kind: "agent", tool_invocation_id: id, tool_id: "tool:agent.spawn", operation_status: "finished", outcome: "success", has_prompt: true, prompt_preview: { text: TASK, truncated: false, omitted_chars: 0, max_chars: 10000 }, spawn_state: "created", child_conversation_id: childConversation, child_turn_id: childTurn, child_teammate_id: teammate, child_turn_status: "completed" },
			content_refs: [], evidence_refs: [], related_refs: [], actions: [],
		} }));
	}
	await page.route(`**/sessions/${SESSION_ID}/operations/${READ_OP}*`, (route) => route.fulfill({ json: {
		status: "ok", session_id: SESSION_ID, view_boundary: { kind: "current_latest" }, operation: operation(READ_OP, "tool:file.read", "Read file", FILE_PATH),
		title: "Read file", summary: "Read 185 line(s) from tools/industry_scope_flow.py (truncated).", detail_kind: "file_read",
		view: {
			kind: "file_read", tool_invocation_id: READ_OP, tool_id: "tool:file.read", tool_kind: "file", invocation_surface: "ai_node_tool_call",
			operation_status: "finished", outcome: "success",
			target_path: { value_kind: "absolute", is_absolute: true, inside_project: true, relative_path: FILE_PATH, display_name: "industry_scope_flow.py" },
			exists: true, encoding: "utf8", size_bytes: 25478, line_count: 506,
			range: { start_line: 1, line_count: 185, start_byte: 0, end_byte: 19209 }, request: { start_line: 1, max_lines: 185, max_bytes: 20000 },
			preview: FILE_TEXT, preview_omitted: false, truncated: true, sha256: "a".repeat(64),
		},
		evidence_refs: [], content_refs: [], related_refs: [], actions: [],
	} }));
	await page.route(`**/sessions/${SESSION_ID}/teammates`, async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.teammates.push({ schema_version: 1, teammate_id: HIDDEN_TEAMMATE, name: "Hidden persona", description: "Reviewer", definition_hash: "peek", project_relative_path: ".nimblings/teammates/teammate_hidden.md", reasoning_effort: "inherit", tags: [] });
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/teammates/${HIDDEN_TEAMMATE}`, (route) => route.fulfill({ json: {
		status: "ok", session_id: SESSION_ID,
		teammate: { schema_version: 1, teammate_id: HIDDEN_TEAMMATE, name: "Hidden persona", description: "Reviewer", definition_hash: "peek",
			project_relative_path: ".nimblings/teammates/teammate_hidden.md", prompt: "Read-only review.", reasoning_effort: "inherit", tags: [],
			runtime_actor: { actor_id: "actor_hidden", actor_kind: "teammate", primary_conversation_id: HIDDEN_CONV, lifecycle: "active", created_at: AT, updated_at: AT },
			participation: { actor_count: 1, conversation_count: 1, open_conversation_count: 1, turn_count: 1, active_turn_count: 0 } },
	} }));
	await page.route(`**/sessions/${SESSION_ID}/teammates/${DEVELOPER_TEAMMATE}`, async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.teammate.runtime_actor = { actor_id: "actor_developer", actor_kind: "teammate", primary_conversation_id: DEVELOPER_CONV, lifecycle: "active", created_at: AT, updated_at: AT };
		body.teammate.participation = { actor_count: 1, conversation_count: 1, open_conversation_count: 1, turn_count: 1, active_turn_count: 0 };
		await route.fulfill({ response, json: body });
	});
	const hiddenOwner = { kind: "actor", actor_id: "actor_hidden", actor_kind: "teammate", parent_actor_id: "actor_captain", teammate_id: HIDDEN_TEAMMATE, lifecycle: "active" };
	await page.route(`**/sessions/${SESSION_ID}/conversations/${HIDDEN_CONV}*`, (route) => shapedConversation(route, HIDDEN_CONV, hiddenOwner, fromCaptain, (body) => {
		const turn = body.recent_turns[0]!;
		const base = Math.max(0, ...turn.items.map((item) => (item as { item_ordinal: number }).item_ordinal)) + 1;
		turn.items.push(
			...toolPair(HIDDEN_CONV, turn.turn_id, base, operation(READ_OP, "tool:file.read", "Read file", FILE_PATH), {
				file_read: { start_line: 1, end_line: 185, line_count: 185, total_lines: 506, start_byte: 0, end_byte: 19209, size_bytes: 25478, truncated: true },
			}),
			...toolPair(HIDDEN_CONV, turn.turn_id, base + 2, operation(SPAWN_TEAMMATE_OP, "tool:agent.spawn", "Agent", TASK), {
				agent: { task_label: TASK, prompt_available: true, spawn_state: "created", parent_conversation_id: HIDDEN_CONV, parent_turn_id: turn.turn_id,
					child_actor_id: "actor_developer", child_actor_kind: "teammate", child_teammate_id: DEVELOPER_TEAMMATE, child_conversation_id: DEVELOPER_CONV,
					child_turn_id: "turn_developer_1", child_turn_status: "completed", child_started_at: "2026-10-19T00:00:01.000Z", child_terminal_at: AT },
			}),
			...toolPair(HIDDEN_CONV, turn.turn_id, base + 4, operation(SPAWN_AGENT_OP, "tool:agent.spawn", "Agent", "Write minimal support scripts for the Graph"), {
				agent: { task_label: "Write minimal support scripts and unit tests for the Graph", prompt_available: true, spawn_state: "created", parent_conversation_id: HIDDEN_CONV, parent_turn_id: turn.turn_id,
					child_actor_id: "actor_research", child_actor_kind: "ordinary", child_conversation_id: AGENT_CONV,
					child_turn_id: agentTurnId, child_turn_status: "completed", child_started_at: "2026-10-19T00:00:01.000Z", child_terminal_at: AT },
			}),
		);
	}));
	const developerOwner = { kind: "actor", actor_id: "actor_developer", actor_kind: "teammate", parent_actor_id: "actor_hidden", teammate_id: DEVELOPER_TEAMMATE, lifecycle: "active" };
	await page.route(`**/sessions/${SESSION_ID}/conversations/${DEVELOPER_CONV}*`, (route) => shapedConversation(route, DEVELOPER_CONV, developerOwner, fromHidden, body => { const turn = body.recent_turns[0]!; turn.turn_id = "turn_developer_1"; for (const item of turn.items as Array<{producer_turn_id?: string}>) item.producer_turn_id = turn.turn_id; }));
	await page.route(`**/sessions/${SESSION_ID}/conversations/${AGENT_CONV}*`, async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		if (body.status === "ok") {
			body.conversation.owner = { kind: "actor", actor_id: "actor_research", actor_kind: "ordinary", parent_actor_id: "actor_hidden", lifecycle: "active" };
			body.conversation.accepts_messages = false; body.conversation.message_refusal = "task_finished";
			delete body.conversation.graph_ai_node_target; delete body.room;
			for (const turn of body.recent_turns) { turn.status = "completed"; turn.terminal_at = AT; turn.delegation = fromHidden; delete turn.node_run_id; delete turn.node_ref; delete turn.active_model_call_id; }
			body.pending_input_requests = []; body.queued_inputs = []; body.pending_agent_messages = [];
		}
		await route.fulfill({ response, json: body });
	});
	for (const conversationId of [HIDDEN_CONV, DEVELOPER_CONV]) {
		// These active Teammates accept later direct messages even after a task Turn finishes.
		await page.route(url => url.pathname === `/sessions/${SESSION_ID}/queue` && url.searchParams.get("queue_scope") === `conversation:${conversationId}`,
			route => route.fulfill({ json: {
				status: "ok", kind: "queue", session_id: SESSION_ID, queue_scope: `conversation:${conversationId}`,
				snapshot_event_seq: 100, held: false, pending_count: 0, items: [],
				execution_target: { available: false, reason: "interrupt_turn_unavailable" },
				page: { limit: 30, has_more: false },
			} }));
		await page.route(`**/sessions/${SESSION_ID}/conversations/${conversationId}/steers*`, route => route.fulfill({ json: {
			status: "ok", kind: "turn_steers", session_id: SESSION_ID, conversation_id: conversationId,
			snapshot_event_seq: 100, total_count: 0, visible_count: 0, items: [],
			execution_target: { available: false, reason: "no_active_turn" }, page: { limit: 50, has_more: false },
		} }));
	}

}

async function openHiddenPersona(page: Page) {
	await page.locator(".tree-title", { hasText: "Hidden persona" }).click();
	await expect(page.locator(".teammate-conversation-page h2")).toHaveText("Hidden persona");
}

for (const theme of ["classic", "notebook"]) test(`sidebar and tab markers follow the agreed status vocabulary, keep spinning under reduced motion, and remember what was viewed (${theme})`, async ({ page }) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await installRoutes(page);
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const captainMarker = page.locator(`[data-tree-item-id="${ROOT_ELEMENT_ID}"] .tree-status-marker`);
	await expect(captainMarker).toHaveAttribute("data-status", "waiting_agent");
	// Captain waiting for an Agent it spawned keeps the yellow spinning ring; a node waiting for one is green.
	await expect(captainMarker).toHaveClass(/shape-ring tone-warning is-animated/);
	await expect(captainMarker).toHaveAttribute("aria-label", "Waiting for an Agent");
	expect(await captainMarker.evaluate((node) => getComputedStyle(node).animationName)).toBe("activity-spin");
	await page.emulateMedia({ reducedMotion: "reduce" });
	expect(await captainMarker.evaluate((node) => getComputedStyle(node).animationName)).toBe("activity-spin");
	const hidden = page.locator(".tree-title", { hasText: "Hidden persona" }).locator(".tree-status-marker");
	await expect(hidden).toHaveClass(/shape-dot tone-success/);
	await expect(hidden).toHaveAttribute("data-unread", "true");
	const developer = page.locator(".tree-title", { hasText: "Developer" }).locator(".tree-status-marker");
	await expect(developer).toHaveClass(/shape-dot tone-danger/);
	await expect(developer).toHaveAttribute("data-status", "failed");
	await page.locator(".tree-nav").screenshot({ path: join(EVIDENCE_DIR, "screenshots", "sidebar-status-markers.png") });
	// Opening the Teammate marks its finished result as viewed; the mark survives a reload.
	await openHiddenPersona(page);
	// A viewed finished result shows no marker and keeps no slot.
	await expect(hidden).toHaveCount(0);
	await page.reload();
	await expect(page.locator(".tree-title", { hasText: "Hidden persona" })).toBeVisible();
	await expect(page.locator(".tree-title", { hasText: "Hidden persona" }).locator(".tree-status-marker")).toHaveCount(0);
	// The Captain tab carries the same marker as the sidebar.
	await page.locator(`[data-tree-item-id="${ROOT_ELEMENT_ID}"]`).click();
	await expect(page.locator('[role="tab"] .tab-status-marker[data-status="waiting_agent"]')).toHaveCount(1);
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

for (const theme of ["classic", "notebook"]) test(`Read file rows show the lines actually read and the detail shows only that range (${theme})`, async ({ page }) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await installRoutes(page);
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openHiddenPersona(page);
	const row = page.locator(`[data-tool-invocation-id="${READ_OP}"]`);
	const columns = await page.locator('.conversation-history-viewport').evaluate((element, inset) => ({ outer: element.getBoundingClientRect().left + parseFloat(getComputedStyle(element).paddingLeft), inset }), theme === 'notebook' ? 96 : 11);
	for (const source of await page.locator('.conversation-delegation-label, .conversation-delegation-footer').all()) {
		expect(Math.abs((await source.boundingBox())!.x - columns.outer - columns.inset)).toBeLessThan(1);
	}
	expect(Math.abs((await row.boundingBox())!.x - columns.outer)).toBeLessThan(1);
	await expect(row.locator(".tool-primary")).toHaveText(FILE_PATH);
	await expect(row.locator(".tool-secondary")).toHaveText("L1-185 of 506");
	await row.locator("button", { hasText: "Open detail" }).click();
	const detail = page.locator(".operation-detail-page");
	await expect(detail.locator(".file-read-path")).toHaveText(`${FILE_PATH} · L1-185 of 506 lines · bytes 0-19209 of 25478`);
	await expect(detail.locator(".file-read-request")).toHaveText("Requested: start_line 1 · max_lines 185 · max_bytes 20000");
	const code = detail.locator(".source-code-viewer").first();
	await expect(code).toContainText("line 1 of the industry scope flow");
	await expect(code).toContainText("line 185 of the industry scope flow");
	await expect(code).not.toContainText("line 186");
	// No storage metadata block: the requested and actual ranges above are the whole story.
	await expect(detail.locator("summary", { hasText: "Technical metadata" })).toHaveCount(0);
	await detail.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "file-read-range-detail.png") });
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

for (const theme of ["classic", "notebook"]) for (const delivered of [false, true]) test(`full Teammate conversation footer uses the exact delivery time (${theme}, ${delivered ? "delivered" : "not delivered"})`, async ({ page }) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await installRoutes(page);
	if (!delivered) delete fromHidden.result_returned_at;
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openHiddenPersona(page);
	await page.locator(`[data-tool-invocation-id="${SPAWN_TEAMMATE_OP}"]`).getByRole("button", { name: "Open detail", exact: true }).click();
	await expect(page.locator('.operation-detail-page .conversation-delegation-footer')).toHaveCount(0);
	await page.locator('.tree-title', {hasText:'Developer'}).click();
	const footer = page.locator(".conversation-delegation-footer").first();
	if (delivered) {
		await expect(footer).toContainText("Result returned");
  await expect(footer).toContainText("Hidden persona");
  await expect(footer).toContainText(/completed/i);
		await expect(footer.locator("time")).toHaveAttribute("datetime", DELIVERED_AT);
		await expect(footer.locator("time")).not.toHaveAttribute("datetime", AT);
	} else {
		await expect(footer).toContainText(/result not yet returned/i);
		await expect(footer.locator("time")).toHaveCount(0);
	}
	await page.screenshot({ path: join(EVIDENCE_DIR, `returned-${theme}-${delivered ? "delivered" : "pending"}.png`) });
});

for (const theme of ["classic", "notebook"]) test(`a Teammate task opens its exact operation; ordinary conversations stay independent (${theme})`, async ({ page }) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await installRoutes(page);
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openHiddenPersona(page);
	await expect(page.locator(".conversation-delegation-label").first()).toContainText("Task from Captain");
	await expect(page.locator(".conversation-delegation-footer").first()).toContainText("Result returned to Captain");
	await expect(page.locator(".agent-message-composer")).toHaveCount(1);
	const teammateRow = page.locator(`[data-tool-invocation-id="${SPAWN_TEAMMATE_OP}"]`);
	await expect(teammateRow.locator(".tool-kind")).toHaveText("Teammate");
	await expect(teammateRow.locator(".tool-primary")).toHaveText(`Developer · ${TASK}`);
	await teammateRow.locator("button", { hasText: "Open detail" }).click();
	await expect(page.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute("id", /operation%3Atool_invocation_spawn_teammate_e2e/);
	await expect(page.locator(".operation-detail-page")).toBeVisible();
	await expect(page.locator(".operation-detail-page .conversation-delegation-label")).toContainText("Task from Hidden persona");
	await expect(page.locator(".operation-detail-page .conversation-delegation-footer")).toHaveCount(0);
	await expect(page.getByTestId("agent-detail-state")).toContainText(/completed/i);
	await page.locator(".operation-detail-page").screenshot({ path: join(EVIDENCE_DIR, "screenshots", "teammate-delegation-segment.png") });
	const tabsBefore = await page.locator('[role="tab"]').count();
	await page.locator(".tree-title", { hasText: "Developer" }).click();
	expect(await page.locator('[role="tab"]').count()).toBe(tabsBefore + 1);
	await expect(page.locator('[role="tab"][aria-selected="true"]')).toContainText("Developer");
	await openHiddenPersona(page);
	const agentRow = page.locator(`[data-tool-invocation-id="${SPAWN_AGENT_OP}"]`);
	await expect(agentRow.locator(".tool-kind")).toHaveText("Agent");
	await agentRow.locator("button", { hasText: "Open detail" }).click();
	await expect(page.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute("id", /operation%3Atool_invocation_spawn_agent_e2e/);
	await expect(page.locator(".operation-detail-page .conversation-page")).toBeVisible();
	await expect(page.locator(".agent-message-composer")).toHaveCount(0);
	await expect(page.locator(".operation-detail-page .conversation-delegation-label")).toContainText("Task from Hidden persona");
	await expect(page.locator(".operation-detail-page .conversation-delegation-footer")).toHaveCount(0);
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

for (const theme of ["classic", "notebook"]) test(`finished work shows unread until opened: a Teammate opened while running, and a Graph whose Run ended in the background (${theme})`, async ({ page }) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await installRoutes(page);
	hiddenStatus = "running";
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const hidden = () => page.locator(".tree-title", { hasText: "Hidden persona" }).locator(".tree-status-marker");
	await expect(hidden()).toHaveAttribute("data-status", "running");
	// Opening the Teammate while it runs must not pre-mark the result it has not produced yet.
	await openHiddenPersona(page);
	await page.locator(`[data-tree-item-id="${ROOT_ELEMENT_ID}"]`).click();
	await expect(page.locator('[role="tab"][aria-selected="true"]')).toContainText("Captain");
	hiddenStatus = "completed";
	flowRunFinished = true;
	publishTargetUpdated();
	await expect(hidden()).toHaveAttribute("data-unread", "true");
	await expect(hidden()).toHaveClass(/shape-dot tone-success/);
	const hiddenTab = page.locator('[role="tab"]', { hasText: "Hidden persona" });
	await expect(hiddenTab.locator(".tab-status-marker")).toHaveAttribute("data-unread", "true");
	// The Graph keeps its finished Run as status and unread identity instead of falling back to "ready".
	const graph = () => page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"] .tree-status-marker`);
	await expect(graph()).toHaveAttribute("data-status", "succeeded");
	await expect(graph()).toHaveAttribute("data-unread", "true");
	await page.locator(".tree-nav").screenshot({ path: join(EVIDENCE_DIR, "screenshots", "sidebar-unread-after-background-finish.png") });
	await hiddenTab.click();
	// Viewed finished work shows no marker at all (no grey dot, no slot) in the sidebar and on the tab.
	await expect(hidden()).toHaveCount(0);
	await expect(hiddenTab.locator(".tab-status-marker")).toHaveCount(0);
	await page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`).click();
	await expect(graph()).toHaveCount(0);
	await page.reload();
	await expect(page.locator(".tree-title", { hasText: "Hidden persona" })).toBeVisible();
	await expect(page.locator(".tree-title", { hasText: "Hidden persona" }).locator(".tree-status-marker")).toHaveCount(0);
	await expect(page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"]`)).toBeVisible();
	await expect(page.locator(`[data-tree-item-id="graph:${GRAPH_ID}"] .tree-status-marker`)).toHaveCount(0);
	// The read mark that hides it is the finished Run's identity (FlowRun id + succeeded), not a "ready" fallback.
	const graphReadMark = await page.evaluate(([session, key]) =>
		(JSON.parse(localStorage.getItem(`nimblings:readMarks:${encodeURIComponent(session)}`) ?? "{}") as Record<string, string>)[key],
		[SESSION_ID, `graph:${GRAPH_ID}`] as const);
	expect(graphReadMark).toMatch(/^[^:]+:succeeded$/);
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

for (const theme of ['classic', 'notebook']) test(`Teammate current source explains what queued messages wait for (${theme})`, async ({page}, info) => {
 await installRoutes(page); await page.setViewportSize({width:1440,height:900});
 await page.addInitScript(theme=>localStorage.setItem('nimblings:theme',theme),theme);
 let source='background';
 await page.route(`**/sessions/${SESSION_ID}/conversations/${HIDDEN_CONV}*`, route=>shapedConversation(route,HIDDEN_CONV,{kind:'actor',actor_id:'actor_hidden',actor_kind:'teammate',teammate_id:HIDDEN_TEAMMATE,lifecycle:'active'},fromCaptain, raw=>{
  const body=raw as unknown as import('../../../../server').ConversationPageDTO,turn=body.recent_turns[0]!;
  turn.status=source==='idle'?'completed':'running';delete turn.terminal_at;delete turn.delegation;
  if(source==='foreground'||source==='background')turn.delegation={...fromCaptain,mode:source,result_returned_at:undefined};
  if(source==='node'||source==='questionnaire'){
   turn.node_run_id='current_node';turn.node_ref={flow_run_id:FLOW_RUN_ID,graph_node_id:'review',node_label:'Catalog check',graph_name:'Release audit'} as NonNullable<typeof turn.node_ref>;
   body.room={graph_id:GRAPH_ID,graph_version_id:GRAPH_VERSION_ID,flow_run_id:FLOW_RUN_ID,graph_node_id:'review',node_run_id:'current_node',node_label:'Catalog check',state:source==='node'?'working':'questionnaire'};
   if(source==='questionnaire')turn.status='completed';
  }
  turn.items=[];turn.input_item={...turn.input_item!,body:{kind:'text',text:'Review the current catalog',truncated:false,omitted_chars:0,max_chars:100}};
  body.recent_turns=[turn];body.has_older_turns=false;
 }));
 await page.route(url=>url.pathname===`/sessions/${SESSION_ID}/queue`&&url.searchParams.get('queue_scope')===`conversation:${HIDDEN_CONV}`,route=>route.fulfill({json:{
  status:'ok',kind:'queue',session_id:SESSION_ID,queue_scope:`conversation:${HIDDEN_CONV}`,snapshot_event_seq:100,held:false,pending_count:1,pending_ordinary_count:1,
  execution_target:{available:false,reason:'interrupt_turn_unavailable'},page:{limit:30,has_more:false},
  items:[{kind:'input',command_id:'later_message',command_type:'ainode.send_message',conversation_id:HIDDEN_CONV,input_item_id:'later_input',queue_seq:1,effective_position:1,can_edit:true,preview_parts:[{type:'text',text:'Then review the launch notes'}],preview_truncated:false,created_at:AT,updated_at:AT}]
 }}));
 await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);await openHiddenPersona(page);
 const header=page.locator('.conversation-header-status'),queue=page.locator('.conversation-queue-panel');
 await expect(queue).toContainText('Then review the launch notes');
 await page.screenshot({path:info.outputPath(`r2-7-${theme}-1440.png`)});
 for(const [kind,label] of [['background','Task from Captain · background'],['foreground','Task from Captain · foreground'],['chat','Conversation'],['node','AINode · Release audit / Catalog check'],['questionnaire','AINode · Release audit / Catalog check'],['idle','Idle']]){
  if(source!==kind){source=kind!;await page.reload();await openHiddenPersona(page);}
  const suffix=kind==='idle'?'':kind==='questionnaire'?' · Waiting for your answer':' · running';
  await expect(header).toHaveText(label+suffix);
  const waiting=queue.locator('.conversation-queue-waiting-on');
  if(kind==='idle')await expect(waiting).toHaveCount(0);else await expect(waiting).toHaveText(`Waiting for ${label}`);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 }
});

for (const theme of ['classic', 'notebook']) test(`Teammate turn sources distinguish chat, AINode and both spawn modes (${theme})`, async ({page}, info) => {
 await installRoutes(page); await page.setViewportSize({width:1440,height:1400});
 await page.addInitScript(theme=>localStorage.setItem('nimblings:theme',theme),theme);
 await page.route(`**/sessions/${SESSION_ID}/conversations/${HIDDEN_CONV}*`, route=>shapedConversation(route,HIDDEN_CONV,{kind:'actor',actor_id:'actor_hidden',actor_kind:'teammate',teammate_id:HIDDEN_TEAMMATE,lifecycle:'active'},fromCaptain, raw=>{
  const body=raw as unknown as import('../../../../server').ConversationPageDTO;
  const seed=body.recent_turns[0]!;
  body.recent_turns=['chat','node','captain-foreground','captain-background','teammate-foreground','teammate-background'].map((source,index)=>{
   const turn=structuredClone(seed);turn.turn_id=`review-${source}`;turn.turn_ordinal=index+1;turn.items=[];
   delete turn.delegation;delete turn.node_run_id;delete turn.node_ref;
   turn.parent_turn_id='causal_parent_only';
   turn.input_item={...turn.input_item!,item_id:`input-${source}`,producer_turn_id:turn.turn_id,item_ordinal:index+1,body:{kind:'text',text:`Review ${source}`,truncated:false,omitted_chars:0,max_chars:1000}};
   turn.input_item_id=turn.input_item.item_id;
   if(source!=='chat'){turn.node_run_id=source==='node'?AI_NODE_RUN_ID:`context-${source}`;turn.node_ref={flow_run_id:FLOW_RUN_ID,graph_node_id:source==='node'?'plan_graph':'review_node',node_label:source==='node'?'Catalog check':'Caller AINode'};}
   if(index>1)turn.delegation={...(source.startsWith('captain')?fromCaptain:fromHidden),mode:source.endsWith('background')?'background':'foreground',spawn_operation_id:`spawn-${source}`} as NonNullable<typeof turn.delegation>;
   if(source==='captain-background'){
    turn.items=[0,1].flatMap(call=>toolPair(HIDDEN_CONV,turn.turn_id,20+call*2,
     operation(`review-read-${call}`,'tool:file.read','Read file',FILE_PATH),{})) as typeof turn.items;
   }
   return turn;
  });body.has_older_turns=false;
 }));
 await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);await openHiddenPersona(page);
 await expect(page.getByText('Review teammate-background',{exact:true})).toBeVisible();
 await expect(page.locator(`[data-node-run-id="${AI_NODE_RUN_ID}"] .conversation-visit-number`)).toContainText('Attempt');
 await page.locator('.conversation-history-viewport').evaluate(el=>{el.scrollTop=0;});
 await page.screenshot({path:info.outputPath(`r2-6-${theme}-1440.png`),fullPage:true});
 const sources=page.locator('.conversation-delegation-label');await expect(sources).toHaveCount(4);
 for(const [index,label] of ['Task from Captain · foreground','Task from Captain · background','Task from Hidden persona · foreground','Task from Hidden persona · background'].entries())await expect(sources.nth(index)).toContainText(label);
 await expect(page.locator('.conversation-segment-label')).toHaveCount(1);
 await expect(page.locator('.conversation-segment-label')).toContainText('Catalog check');
 expect(await page.getByText('Review chat',{exact:true}).evaluate(el=>el.closest('.conversation-delegation-row, .conversation-segment-row')===null)).toBe(true);
 const tools=page.locator('[data-delegation-turn-id="review-captain-background"] > .transcript-tool-row');
 await expect(tools).toHaveCount(2);
 const [firstTool,secondTool]=await Promise.all([tools.nth(0).boundingBox(),tools.nth(1).boundingBox()]);
 expect(secondTool!.y-firstTool!.y-firstTool!.height,'gap between tool calls in the same task').toBeCloseTo(0,1);
 for(const row of await page.locator('.conversation-delegation-row').all()){
  await expect(row).toHaveCSS('background-image',/^linear-gradient\(to right,/);
  await expect(row).toHaveCSS('background-size','16px 100%');
  await expect(row).toHaveCSS('background-repeat','no-repeat');
 }
 const colors=await conversationSourceColors(page);
 await writeFile(info.outputPath(`source-colors-${theme}.json`),JSON.stringify(colors,null,2));
 const distance=(a:number[],b:number[])=>Math.hypot(...a.map((value,index)=>value-b[index]!));
 // A different CSS spelling (including transparent) is insufficient: the painted surfaces must separate.
 for(const task of colors.tasks){
  expect(distance(task.background,colors.chat),'task versus ordinary conversation').toBeGreaterThanOrEqual(32);
  for(const node of colors.nodes)expect(distance(task.background,node),'task versus every AINode visit color').toBeGreaterThanOrEqual(28);
  for(const text of task.text)expect(text.contrast,`task text: ${text.label}`).toBeGreaterThanOrEqual(4.5);
 }
 for(const node of colors.nodes)expect(distance(node,colors.chat),'AINode visit versus ordinary conversation').toBeGreaterThanOrEqual(4);
 for(const task of colors.tasks)expect(distance(task.background,colors.tasks[0]!.background)).toBeLessThan(1);
 const bodyLeft=await page.locator('.conversation-history-viewport').evaluate((el,inset)=>el.getBoundingClientRect().left+parseFloat(getComputedStyle(el).paddingLeft)+inset,theme==='notebook'?96:11);
 for(const source of await page.locator('.conversation-delegation-label, .conversation-segment-label').all())expect(Math.abs((await source.boundingBox())!.x-bodyLeft)).toBeLessThan(1);
});

/** Compare the strongest tint at the left edge, composited over its underlying surfaces. */
async function conversationSourceColors(page: Page) {
 return page.evaluate(()=>{
  const context=document.createElement('canvas').getContext('2d',{willReadFrequently:true})!;
  const color=(css:string)=>{context.clearRect(0,0,1,1);context.fillStyle=css;context.fillRect(0,0,1,1);return [...context.getImageData(0,0,1,1).data];};
  const over=(foreground:number[],background:number[])=>foreground.slice(0,3).map((value,index)=>value*foreground[3]!/255+background[index]!*(1-foreground[3]!/255));
  const firstGradientColor=(image:string)=>{
   const stop=image.match(/(?:rgba?|color)\([^)]*\)/)?.[0];
   if(!stop)throw Error(`Unsupported tint: ${image}`);
   return color(stop);
  };
  const background=(element:Element)=>{
   const ancestors:Element[]=[];for(let current:Element|null=element;current;current=current.parentElement)ancestors.unshift(current);
   return ancestors.reduce((paint,ancestor)=>{
    const style=getComputedStyle(ancestor);
    const base=over(color(style.backgroundColor),paint);
    return ancestor.matches('.conversation-delegation-row')&&style.backgroundImage!=='none'?over(firstGradientColor(style.backgroundImage),base):base;
   },[255,255,255]);
  };
  const luminance=(rgb:number[])=>rgb.slice(0,3).map(value=>value/255).map(value=>value<=.04045?value/12.92:((value+.055)/1.055)**2.4).reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index]!,0);
  const contrast=(foreground:number[],paint:number[])=>{const a=luminance(foreground),b=luminance(paint);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);};
  const node=document.querySelector('.conversation-segment-row')!,original=node.getAttribute('data-segment-color');
  const nodes:number[][]=[];
  try{
   for(let index=0;index<6;index++){
    node.setAttribute('data-segment-color',String(index));let paint=background(node);
    const gradient=getComputedStyle(node,'::before').backgroundImage;
    if(gradient!=='none')paint=over(firstGradientColor(gradient),paint);
    nodes.push(paint);
   }
  }finally{if(original===null)node.removeAttribute('data-segment-color');else node.setAttribute('data-segment-color',original);}
  const ordinary=Array.from(document.querySelectorAll('.message-row')).find(row=>row.textContent?.trim()==='Review chat')!;
  if(!ordinary)throw Error('Ordinary direct-chat row missing');
  const tasks=Array.from(document.querySelectorAll('.conversation-delegation-row')).map(row=>({
   background:background(row),
   text:Array.from(row.querySelectorAll('*')).filter(element=>!element.closest('.transcript-tool-row')&&Array.from(element.childNodes).some(child=>child.nodeType===Node.TEXT_NODE&&child.textContent?.trim())).map(element=>({label:element.textContent!.trim().slice(0,60),contrast:contrast(color(getComputedStyle(element).color),background(element))})),
  }));
  return {chat:background(ordinary),nodes,tasks};
 });
}
