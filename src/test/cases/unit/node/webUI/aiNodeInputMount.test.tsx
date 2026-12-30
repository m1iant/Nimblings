import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ConversationPageDTO,
	FlowRunPageDTO,
	SessionPageDTO,
} from "../../../../../server";
import type { QueuePageDTO } from "../../../../../server/conversations/queueRouteContracts";
import type { PageActionDTO } from "../../../../../server/http/routeSharedContracts";
import type { TurnSteersDTO } from "../../../../../server/conversations/steerRouteContracts";
import { AINodeHarnessPanel } from "../../../../../webUI/graphs/pageAINode";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { qk } from "../../../../../webUI/data/queryKeys";
import { IdentityAvatarProvider } from "../../../../../webUI/identityAvatar";

const session = "session_mount",
	flowRunId = "flow_exact",
	nodeId = "node_exact";
const graphId = "graph_exact",
	graphNodeId = "work",
	conversationId = "conversation_exact";
const created = "2026-09-12T00:00:00Z";
const imageUrl = "/sessions/session_mount/artifacts/guide-image/content";
afterEach(() => vi.unstubAllGlobals());

it("routes an ordinary AINode Actor Conversation back to its exact Graph instead of Agent messaging", () => {
	const page = conversation();
	page.conversation.owner = { kind: "actor", actor_id: "actor_ai", actor_kind: "ordinary", parent_actor_id: "actor_captain", lifecycle: "active" };
	page.conversation.graph_ai_node_target = { graph_id: graphId, graph_version_id: "snapshot", graph_node_id: graphNodeId, flow_run_id: flowRunId, node_run_id: nodeId };
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
		createElement(ConversationView, { sessionId: session, conversation: page, openTab: () => undefined })));
	expect(html).toContain("Open in Graph");
	expect(html).toContain("AINode");
	expect(html).not.toContain("agent-message-composer");
});

function stopAction(overrides: Partial<PageActionDTO> = {}): PageActionDTO {
	return {
		action_id: "flow_run.cancel",
		label: "Stop",
		kind: "command",
		target_ref: { kind: "flow_run", session_id: session, flow_run_id: flowRunId },
		...overrides,
	};
}
function flowRun(
	nodeStatus: string,
	flowRunStatus: string,
	actions: PageActionDTO[],
): FlowRunPageDTO {
	return {
		status: "ok",
		kind: "flow_run",
		session_id: session,
		flow_run_id: flowRunId,
		graph_id: graphId,
		graph_version_id: "snapshot",
		flow_status: flowRunStatus,
		created_at: created,
		updated_at: created,
		graph: {
			view: "flow_run",
			graph_version_id: "snapshot",
			flow_run_id: flowRunId,
			nodes: [
				{
					graph_node_id: graphNodeId,
					node_kind: "AINode",
					label: "Exact AINode",
					shape: "rectangle",
					target_ref: {
						kind: "graph_node",
						session_id: session,
						graph_version_id: "snapshot",
						graph_node_id: graphNodeId,
					},
					scope_refs: [],
				},
			],
			edges: [],
			variables: [],
			layout: {
				engine: "deterministic_layered",
				direction: "right",
				graph_hash: "a".repeat(64),
				cache_key: "mount",
				nodes: [
					{ graph_node_id: graphNodeId, x: 0, y: 0, width: 180, height: 100 },
				],
				edges: [],
			},
		},
		nodes: [
			{
				node_run_id: nodeId,
				graph_node_id: graphNodeId,
				attempt: 1,
				status: nodeStatus,
				execution_state: "ran",
				has_error: false,
				created_at: created,
				pending_ai_node_user_message_count: 0,
				ai_node_runtime: {
					actor_id: "teammate_actor",
					conversation_id: conversationId,
					turn_id: "turn_current",
				},
				ai_node_interaction: {
					state: "waiting_interaction",
					can_send_message: true,
					can_continue: true,
					continue_selection_order: [
						"user_text",
						"latest_assistant_output",
						"fixed_fallback",
					],
					conversation_id: conversationId,
					turn_id: "turn_current",
					actions: [
						{ action_id: "ai_node.placeholder", label: "Placeholder", kind: "command" },
						{
							action_id: "ai_node.continue",
							label: "Continue",
							kind: "command",
						},
					],
				},
			},
		],
		outputs: [],
		pending_ai_node_user_messages: [],
		actions,
		variables: [],
		guard_checks: [],
		guard_policy_decisions: [],
		active_operations: [],
		recent_operations: [],
		active_search_exhausted: true,
		recent_search_exhausted: true,
		node_results: [],
		output_node_emissions: [],
	};
}
function conversation(closed = false): ConversationPageDTO {
	const target = {
		kind: "conversation" as const,
		session_id: session,
		conversation_id: conversationId,
	};
	return {
		status: "ok",
		kind: "conversation",
		session_id: session,
		conversation_id: conversationId,
		title: "AINode conversation",
		conversation_status: closed ? "closed" : "open",
		target_ref: target,
		read_model_hints: [],
		related_refs: [],
		conversation: {
			conversation_id: conversationId,
			owner: {
				kind: "actor",
				actor_id: "teammate_actor",
				actor_kind: "teammate",
				teammate_id: "teammate",
				lifecycle: closed ? "closed" : "active",
			},
			title: "AINode conversation",
			status: closed ? "closed" : "open",
			created_at: created,
			target_ref: target,
			model_selection: {
				status: "available", source: "current_configuration", scope: "flow",
				provider_id: "openai", model_id: "gpt-6-astra", reasoning_effort: "xhigh",
				effort_source: "role_configuration",
				control: {
					session_id: session, conversation_id: conversationId, revision: 0,
					model_id: null, reasoning_effort: null, editable: !closed,
					inherited: { provider_id: "openai", model_id: "gpt-6-astra",
						reasoning_effort: "xhigh", effort_source: "role_configuration" },
				},
			},
		},
		recent_turns: [],
		queued_inputs: [],
		pending_input_requests: [],
		has_older_turns: false,
		has_more_queued_inputs: false,
		limits: { turns: 20, queued_inputs: 30, item_preview_chars: 1000 },
	};
}
function guidance(): TurnSteersDTO {
	return {
		status: "ok",
		kind: "turn_steers",
		session_id: session,
		conversation_id: conversationId,
		snapshot_event_seq: 40,
		total_count: 3,
		execution_target: {
			available: true,
			kind: "ainode",
			conversation_id: conversationId,
			expected_turn_id: "turn_current",
			expected_node_run_id: nodeId,
		},
		items: [
			{
				steer_command_id: "undelivered",
				client_command_id: "client_undelivered",
				input_item_id: "guide_item",
				target_turn_id: "turn_prior",
				status: "needs_retarget",
				accepted_event_seq: 10,
				conversation_id: conversationId,
				created_at: created,
				parts: [
					{ type: "text", text: "Keep this undelivered guidance before" },
					{
						type: "image",
						artifact_id: "guide-image",
						content_url: imageUrl,
						mime: "image/png",
						width: 2,
						height: 2,
						detail: "auto",
					},
					{ type: "text", text: "after the attachment" },
				],
				images: [
					{
						source_item_id: "guide_item",
						part_ordinal: 1,
						artifact_id: "guide-image",
						sha256: "a".repeat(64),
						size_bytes: 4,
					},
				],
			},
			{
				steer_command_id: "applied",
				client_command_id: "client_applied",
				input_item_id: "applied_item",
				target_turn_id: "turn_prior",
				status: "applied",
				accepted_event_seq: 11,
				conversation_id: conversationId,
				created_at: created,
				application: {
					event_seq: 20,
					model_call_id: "failed_model",
					model_input_ordinal: 2,
					model_operation_status: "finished",
					model_outcome: "failure",
				},
				parts: [
					{ type: "text", text: "Keep the failed model delivery status" },
				],
				images: [],
			},
		],
		page: { limit: 2, has_more: true, next_cursor: "next-page" },
	};
}
function mount(
	options: {
		nodeStatus?: string;
		flowStatus?: string;
		actions?: PageActionDTO[];
		closed?: boolean;
		recovery?: FlowRunPageDTO["recovery"];
		failure?: FlowRunPageDTO["latest_error"];
		teammate?: { id: string; name?: string };
		room?: "working" | "questionnaire" | "waiting_reply";
	} = {},
) {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: Number.POSITIVE_INFINITY,
				gcTime: Number.POSITIVE_INFINITY,
				retry: false,
			},
		},
	});
	const fetch = vi.fn(() =>
		Promise.reject(new Error("SSR mount must not fetch")),
	);
	vi.stubGlobal("fetch", fetch);
	const sessionPage: SessionPageDTO = {
		status: "ok",
		kind: "session",
		session_id: session,
		session_status: "open",
		execution_control: { status: "running", control_sequence: 0 },
		graphs: [],
		active_flow_run_ids: [],
		active_flow_runs: [],
		recovery: {
			recovery_flow_run_ids: [],
			interrupted_flow_run_ids: [],
		},
	};
	const queue: QueuePageDTO = {
		status: "ok",
		kind: "queue",
		session_id: session,
		queue_scope: `conversation:${conversationId}`,
		snapshot_event_seq: 40,
		held: false,
		pending_count: 0,
		items: [],
		page: { limit: 30, has_more: false },
	};
	const flowPage = flowRun(
		options.nodeStatus ?? "running",
		options.flowStatus ?? "running",
		options.actions ?? [stopAction()],
	);
	flowPage.recovery = options.recovery;
	flowPage.latest_error = options.failure;
	if (options.failure && flowPage.nodes[0]?.status === "failed") flowPage.nodes[0].has_error = true;
	// AppServer sends ai_node_interaction only after the visit's current Turn completed;
	// a node still working in its room has none.
	if (options.room === "working" && flowPage.nodes[0]) delete flowPage.nodes[0].ai_node_interaction;
	if (options.teammate) {
		flowPage.graph.nodes[0]?.scope_refs.push({
			kind: "teammate",
			session_id: session,
			teammate_id: options.teammate.id,
		});
	}
	client.setQueryData(qk.flowRun(session, flowRunId), flowPage);
	client.setQueryData(qk.teammates(session), {
		status: "ok",
		session_id: session,
		teammates: options.teammate?.name
			? [{ teammate_id: options.teammate.id, name: options.teammate.name }]
			: [],
	});
	client.setQueryData(qk.graphVersion(session, "snapshot"), {
		status: "not_found",
		session_id: session,
		graph_version_id: "snapshot",
	});
	client.setQueryData(
		qk.conversation(
			session,
			conversationId,
			`ai-node:${flowRunId}:${graphNodeId}`,
		),
		conversation(options.closed),
	);
	const owning = conversation(options.closed);
	if (options.room) owning.room = {
		flow_run_id: flowRunId, node_run_id: nodeId, graph_node_id: graphNodeId, node_label: "Exact AINode",
		graph_id: graphId, graph_version_id: "snapshot", state: options.room,
	};
	client.setQueryData(qk.conversation(session, conversationId), owning);
	client.setQueryData(
		qk.steerPage({ sessionId: session, conversationId }),
		guidance(),
	);
	client.setQueryData(
		qk.queuePage({ sessionId: session, queueScope: queue.queue_scope }),
		queue,
	);
	client.setQueryData(qk.session(session), sessionPage);
	try {
		const html = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(IdentityAvatarProvider, { sessionId: session }, createElement(AINodeHarnessPanel, {
					sessionId: session,
					graphId,
					graphNodeId,
					flowRunId: flowRunId,
					nodeRunId: nodeId,
					openTab: () => {},
				})),
			),
		);
		expect(fetch).not.toHaveBeenCalled();
		return html;
	} finally {
		client.clear();
	}
}
function buttonNames(html: string): string[] {
	return [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map(
		(match) =>
			(match[1] ?? "")
				.replace(/<[^>]*>/g, "")
				.replace(/\s+/g, " ")
				.trim(),
	);
}
function expectPendingMessagesReadable(html: string) {
	expect(html).toContain('aria-label="Queued inputs"');
	expect(html).toContain("Keep this undelivered guidance before");
	expect(html).toContain(`src="${imageUrl}"`);
	expect(html.indexOf("before")).toBeLessThan(html.indexOf("<img"));
	expect(html.indexOf("<img")).toBeLessThan(
		html.indexOf("after the attachment"),
	);
	expect(html).toContain("Task ended before this message was delivered.");
	expect(html).not.toContain("Keep the failed model delivery status");
	expect(html).not.toContain(
		"Included in a model request that did not complete successfully",
	);
	expect(buttonNames(html)).toContain("Refresh");
 expect(html).not.toContain("Task guidance");
 expect(html).not.toContain("Refresh guidance");
	expect(buttonNames(html)).not.toContain("Load more guidance");
	expect(html).not.toContain("model_input_ordinal");
}

describe("actual AINode input mount", () => {
	it.each([
		["waiting_reply", "Waiting for your reply", "Reply to Exact AINode"],
		["questionnaire", "Waiting for your answer", "Write to Exact AINode instead of answering the questionnaire"],
		["working", "running", "Guide Exact AINode · it reads this before its next step"],
	] as const)("shows the node's %s room in its header and message box", (room, chip, placeholder) => {
		// The NodeRun stays running while it waits after a plain-text reply; the room tells them apart.
		const html = mount({ room });
		expect(html).toMatch(new RegExp(`class="state-chip[^"]*">${chip}</span>`));
		expect(html).toContain(`placeholder="${placeholder}"`);
	});
	it.each(["running", "paused", "waiting_input", "waiting_agent", "waiting_tool"])(
		"keeps the exact %s AINode model selection editable",
		(nodeStatus) => {
			expect(mount({ nodeStatus })).toContain('aria-label="Change provider, model and reasoning effort for this conversation"');
		},
	);
	it("keeps active guidance and the composer while leaving Stop in the Session shell", () => {
		const html = mount();
		expectPendingMessagesReadable(html);
		expect(html).toContain("<textarea");
		expect(buttonNames(html)).toContain("Cancel");
		expect(buttonNames(html)).toContain("Send");
		expect(buttonNames(html)).not.toContain("Stop FlowRun");
		for (const retired of [
			"Stop",
			"Pause",
			"Continue",
			"Complete",
			"Pause Session",
			"Continue Session",
		])
			expect(buttonNames(html)).not.toContain(retired);
	});
	it.each([
		["succeeded", "running"],
		["failed", "running"],
		["running", "succeeded"],
		["running", "cancelled"],
	])(
		"keeps guidance readable for Node=%s / Flow=%s without mutation controls",
		(nodeStatus, flowRunStatus) => {
			const html = mount({ nodeStatus, flowStatus: flowRunStatus });
			expect(html).not.toContain('aria-label="Change provider, model and reasoning effort for this conversation"');
			expectPendingMessagesReadable(html);
			expect(html).toContain("read-only and no longer accepts messages");
			expect(html).not.toContain("<textarea");
			expect(html).not.toContain("<form");
			for (const mutation of [
				"Cancel",
				"Send",
				"Stop FlowRun",
				"Send",
				"Continue",
				"Pause",
				"Complete",
			])
				expect(buttonNames(html)).not.toContain(mutation);
		},
	);
	it.each([
		["missing action", []],
		["disabled action", [stopAction({ disabled: true })]],
		["navigation action", [stopAction({ kind: "navigation" })]],
		[
			"foreign FlowRun",
			[
				stopAction({
					target_ref: {
						kind: "flow_run",
						session_id: session,
						flow_run_id: "other_flow",
					},
				}),
			],
		],
		[
			"foreign Session",
			[
				stopAction({
					target_ref: {
						kind: "flow_run",
						session_id: "other_session",
						flow_run_id: flowRunId,
					},
				}),
			],
		],
	])("does not invent a Stop FlowRun control from %s", (ignoredLabel, actions) => {
		const html = mount({ actions });
		expectPendingMessagesReadable(html);
		expect(html).toContain("<textarea");
		expect(buttonNames(html)).not.toContain("Stop FlowRun");
		expect(buttonNames(html)).not.toContain("Stop");
		expect(buttonNames(html)).not.toContain("Continue");
	});
	it("retains readable guidance when the exact owning Conversation is closed", () => {
		const html = mount({ closed: true });
		expectPendingMessagesReadable(html);
		expect(html).toContain("exact open owning Conversation");
		expect(html).not.toContain("<textarea");
		expect(buttonNames(html)).not.toContain("Cancel");
		expect(buttonNames(html)).not.toContain("Stop FlowRun");
	});
});

describe("AINode Teammate binding", () => {
	it("shows the bound role name inside its execution tab", () => {
		const html = mount({
			teammate: { id: "gallery-implementation", name: "Implementation" },
		});
		expect(html).toContain('data-separate-main-panel-tab="true"');
		expect(html).toMatch(
			/<span class="muted ai-node-teammate-label">Teammate<\/span><span class="identity-avatar"[^>]*><img class="identity-avatar-sheet"[^>]*\/><\/span><span class="ai-node-teammate-name" title="Implementation">Implementation<\/span>/,
		);
	});
	it("distinguishes an unassigned role from a missing definition without inventing an Actor name", () => {
		expect(mount()).toContain("Node-specific agent</span>");
		const missing = mount({ teammate: { id: "deleted-role" } });
		expect(missing).toContain("Definition unavailable</span>");
		expect(missing).not.toContain("deleted-role");
	});
});
