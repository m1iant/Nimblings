import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import type { ConversationQueuedInputDTO, SessionPageDTO } from "../../../../../server";
import type { TurnInterruptSummaryDTO } from "../../../../../server/conversations/interruptRouteContracts";
import type {
	QueuePageDTO,
	QueueRowDTO,
} from "../../../../../server/conversations/queueRouteContracts";
import type { TurnSteersDTO } from "../../../../../server/conversations/steerRouteContracts";
import { commandResultDTOSchema } from "../../../../../core";
import { ConversationInputComposer } from "../../../../../webUI/conversations/input/conversationInputComposer";
import { inputCommandReceipt } from "../../../../../webUI/conversations/input/conversationInputAction";
import { ConversationQueuePanel } from "../../../../../webUI/conversations/input/conversationQueuePanel";
import {
	readConversationSteerPages,
	pendingConversationSteers,
	steerStatusText,
} from "../../../../../webUI/conversations/conversationSteerPanel";
import { SessionExecutionControl } from "../../../../../webUI/sessions/sessionExecutionControl";
import { qk } from "../../../../../webUI/data/queryKeys";
import { InterruptCleanupControl } from "../../../../../webUI/sessions/interruptCleanupControl";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";
import { ConversationTransportError } from "../../../../../webUI/conversations/input/conversationInputTransport";

const sessionId = "session_ui";
const conversationId = "conversation_captain";
const requestedBy = { actor_id: "actor_captain", conversation_id: conversationId };
const queueScope = `conversation:${conversationId}`;
const target = {
	available: true,
	kind: "captain",
	conversation_id: conversationId,
	expected_turn_id: "turn_active",
} as const;

function inputRow(id: string, position: number): Extract<QueueRowDTO, { kind: "input" }> {
	return {
		kind: "input",
		command_id: id,
		command_type: "captain.send_message",
		queue_seq: position + 40,
		effective_position: position,
		created_at: "2026-09-12T00:00:00Z",
		updated_at: "2026-09-12T00:00:00Z",
		conversation_id: conversationId,
		input_item_id: `item_${id}`,
		can_edit: true,
		preview_parts: [{ type: "text", text: `Input ${position}` }],
		preview_truncated: false,
	};
}
function queue(
	items: QueueRowDTO[] = [inputRow("one", 1), inputRow("two", 2)],
): QueuePageDTO {
	return {
		status: "ok",
		kind: "queue",
		session_id: sessionId,
		queue_scope: queueScope,
		snapshot_event_seq: 40,
		held: false,
		pending_count: items.length,
		execution_target: target,
		guide_target: target,
		items,
		page: { limit: 30, has_more: false },
	};
}
function steers(): TurnSteersDTO {
	return {
		status: "ok",
		kind: "turn_steers",
		session_id: sessionId,
		conversation_id: conversationId,
		snapshot_event_seq: 40,
		total_count: 1,
		execution_target: target,
		items: [
			{
				steer_command_id: "steer_one",
				input_item_id: "item_steer",
				target_turn_id: "turn_active",
				status: "needs_retarget",
				accepted_event_seq: 22,
				client_command_id: "client_steer",
				conversation_id: conversationId,
				created_at: "2026-09-12T00:00:00Z",
				parts: [{ type: "text", text: "Keep this guidance after completion" }],
				images: [],
			},
		],
		page: { limit: 50, has_more: false },
	};
}
function firstSteer(data: TurnSteersDTO) {
 const first = data.items[0];
 if (!first) throw new Error("Missing input fixture");
 return first;
}

function render(
	node: ReactElement,
	options: {
		paused?: boolean;
		queue?: QueuePageDTO;
		steers?: TurnSteersDTO;
		queueError?: Error;
	} = {},
) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
		},
	});
	client.setQueryData(qk.session(sessionId), {
		status: "ok",
		execution_control: {
			status: options.paused ? "paused" : "running",
			control_sequence: 7,
		},
	});
	const queueData = options.queue ?? queue();
	client.setQueryData(
		qk.queuePage({ sessionId, queueScope: queueData.queue_scope }),
		queueData,
	);
	if (options.queueError) client.getQueryCache().find({ queryKey: qk.queuePage({ sessionId, queueScope: queueData.queue_scope }), exact: true })?.setState({ status: "error", error: options.queueError, fetchStatus: "idle" });
	client.setQueryData(
		qk.steerPage({ sessionId, conversationId }),
		options.steers ?? { ...steers(), items: [], total_count: 0 },
	);
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>{node}</QueryClientProvider>,
	);
	client.clear();
	return html;
}
function buttons(html: string, label: string): string[] {
	return [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
		.map((match) => match[0])
		.filter((button) => button.includes(label));
}

describe("conversation input UI state boundaries", () => {
	it("offers Captain report attachment only after its real conversation exists", () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
		client.setQueryData(qk.reopenReports(sessionId), { status: "ok", reports: [{ report_id: 1, sections: [], copy_text: "Existing report" }] });
		const conversation = buildFreshConversationPageFixture({ sessionId, conversationId, title: "Captain", status: "open", owner: { kind: "actor", actor_id: "actor_captain", actor_kind: "captain", lifecycle: "active" }, now: "2026-11-19T00:00:00Z", messages: [] });
		try {
			for (const captainConversation of [undefined, conversation]) {
				const html = renderToStaticMarkup(<QueryClientProvider client={client}><ConversationInputComposer sessionId={sessionId} target={{ kind: "captain", conversationId }} requestedBy={requestedBy} captainConversation={captainConversation} /></QueryClientProvider>);
				expect(html.includes("Attach report")).toBe(Boolean(captainConversation));
			}
		} finally { client.clear(); }
	});
	it("uses the server queue-source field rather than Item prefixes for Teammate pending previews", () => {
		const page = buildFreshConversationPageFixture({ sessionId, conversationId, title: "Teammate", status: "open", now: "2026-11-15T00:00:00Z", messages: [],
			owner: { kind: "actor", actor_id: "actor_teammate", actor_kind: "teammate", lifecycle: "active" } });
		page.pending_agent_messages = [
			{ item_id: "item_agent_direct_command_backed", text: "SHOWN IN QUEUE PANEL", created_at: "2026-11-15T00:00:00Z", queued_command: true },
			{ item_id: "item_without_legacy_prefix", text: "DIRECT ITEM PREVIEW", created_at: "2026-11-15T00:00:00Z", queued_command: false },
		];
		const html = render(<ConversationView sessionId={sessionId} conversation={page} openTab={() => undefined} />);
		expect(html).not.toContain("Queued · SHOWN IN QUEUE PANEL");
		expect(html).toContain("Queued · DIRECT ITEM PREVIEW");
	});

	it.each(["teammate", "nimbling", "ordinary"] as const)("opens the unified graph-external management queue above the composer for Teammate and Nimbling (%s)", actorKind => {
		const page = buildFreshConversationPageFixture({ sessionId, conversationId, title: "Teammate", status: "open", now: "2026-11-15T00:00:00Z", messages: [],
			owner: { kind: "actor", actor_id: "actor_teammate", actor_kind: actorKind, lifecycle: "active" } });
		const html = render(<ConversationView sessionId={sessionId} conversation={page} openTab={() => undefined} />);
		const hasUnifiedQueue = actorKind === "teammate" || actorKind === "nimbling";
		expect(html.includes('class="conversation-queue-panel"')).toBe(hasUnifiedQueue);
		if (hasUnifiedQueue) {
			expect(html.includes("session-file-input")).toBe(actorKind === "teammate");
			expect(html.includes("Upload to project")).toBe(actorKind === "teammate");
			expect(html.match(/class="conversation-queue-panel"/g)).toHaveLength(1);
			expect(html.indexOf('class="conversation-queue-panel"')).toBeLessThan(html.indexOf("ordered-conversation-composer"));
			for (const forbidden of [{ ...page, conversation: { ...page.conversation, status: "closed" as const } }, { ...page, conversation: { ...page.conversation, accepts_messages: false } }])
				expect(render(<ConversationView sessionId={sessionId} conversation={forbidden} openTab={() => undefined} />)).not.toContain('class="conversation-queue-panel"');
			expect(render(<ConversationView sessionId={sessionId} conversation={page} showComposer={false} openTab={() => undefined} />)).not.toContain('class="conversation-queue-panel"');
		}
	});
	it("hides a terminal empty/cancelled queue despite stale management rows and expected missing-owner error", () => {
		const missingOwner = new ConversationTransportError({ kind: "rejected", operation: "read", code: "queue_scope_not_found", httpStatus: 404, message: "This action is currently unavailable. Refresh its execution state.", disposition: "refresh_and_review" });
		const cancelled = steers();
		cancelled.items[0] = { ...firstSteer(cancelled), status: "cancelled" };
		const html = render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} canManage={false} readOnlyQueue={{ inputs: [], hasMore: false, refresh: () => undefined }} />, { queue: queue(), steers: cancelled, queueError: missingOwner });
		expect(html).toBe("");
	});
	it("retains actual terminal queued input and Guide content with ordered images and no invalid actions", () => {
		const retained: ConversationQueuedInputDTO = { command_id: "retained_command", command_type: "ainode.send_message", queue_scope: queueScope, queue_seq: 41, queue_position: 1, status: "queued", created_at: "now", updated_at: "now",
			item: { item_id: "retained_item", conversation_id: conversationId, item_ordinal: 9, item_kind: "user_input", artifact_refs: [], created_at: "now", body: { kind: "text", text: "Before retained image After retained image", truncated: false, omitted_chars: 0, max_chars: 1000,
				parts: [{ type: "text", text: "Before retained image" }, { type: "image", artifact_id: "image_retained", content_url: "/sessions/session_ui/artifacts/image_retained/content", mime: "image/png", width: 1, height: 1, detail: "auto" }, { type: "text", text: "After retained image" }] } } };
		const html = render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} canManage={false} readOnlyQueue={{ inputs: [retained], hasMore: false, refresh: () => undefined }} />, { queue: queue(), steers: steers() });
		expect(html).toContain('state-chip">2</span>');
		expect(html).toContain("Keep this guidance after completion");
		expect(html).toContain("image_retained/content");
		expect(html.indexOf("Before retained image")).toBeLessThan(html.indexOf("After retained image"));
		expect(html).not.toContain("Input 1");
		for (const label of ["Cancel", "Run now", "Hold queue", "Clear queue", "Edit", "Send"]) expect(buttons(html, label)).toHaveLength(0);
	});
	it.each([false, true])("distinguishes an initial Guide failure from a background refresh (cached=%s)", (cached) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
		const key = qk.steerPage({ sessionId, conversationId });
		client.setQueryData(key, { ...steers(), items: [], total_count: 0 });
		client.getQueryCache().find({ queryKey: key, exact: true })?.setState({ ...(!cached ? { data: undefined } : {}), status: "error", error: new Error("Connection failed"), fetchStatus: "idle" });
		try {
			const html = renderToStaticMarkup(<QueryClientProvider client={client}><ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} canManage={false} readOnlyQueue={{ inputs: [], hasMore: false, refresh: () => undefined }} /></QueryClientProvider>);
			if (cached) return expect(html).toBe("");
			expect(html).toContain('role="alert"');
			expect(html).toContain("could not be read");
		} finally { client.clear(); }
	});
	it("hides empty queues and cancelled-only guidance while preserving undelivered guidance", () => {
		expect(render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} />, { queue: queue([]) })).toBe("");
		const cancelled = steers();
		cancelled.items[0] = { ...firstSteer(cancelled), status: "cancelled" };
		cancelled.visible_count = 0;
		expect(render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} />, { steers: cancelled, queue: queue([]) })).toBe("");
		const mixed = steers();
		mixed.items.push(firstSteer(cancelled));
		mixed.total_count = 2;
		mixed.visible_count = 1;
		const html = render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} />, { steers: mixed, queue: queue([]) });
		expect(html).toContain('state-chip">1</span>');
		expect(html).toContain("Send");
		expect(html).not.toContain("Cancelled before delivery");
	});
 it("shows pending messages once in the ordinary queue and removes applied, cancelled and retargeted messages", () => {
  const data = steers();
  const source = inputRow("source", 1);
  source.input_item_id = firstSteer(data).input_item_id;
  data.items[0] = { ...firstSteer(data), status: "pending", source_queue_command_id: source.command_id };
  const html = render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} />, { steers: data, queue: queue([source]) });
  expect(html.match(/class="managed-queue-item"/g)).toHaveLength(1);
  expect(html).toContain("Waiting for the next model request");
  expect(html).not.toContain("Task guidance");
  expect(html).not.toContain("Refresh guidance");
  expect(html).toContain("Hold queue");
  expect(html).toContain("Clear queue");
  for (const status of ["applied", "cancelled", "retargeted"] as const) {
   const resolved = { ...data, items: [{ ...firstSteer(data), status }] };
   expect(render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} />, { steers: resolved, queue: queue([]) })).toBe("");
  }
 });
 it("keeps Turn filtering exact and renders ordered images in the full queue", () => {
  const data = steers();
  data.items.push({ ...firstSteer(data), steer_command_id: "other", target_turn_id: "other_turn" });
  firstSteer(data).parts = [
   { type: "text", text: "Before image" },
   { type: "image", artifact_id: "image_1", content_url: "/sessions/session_ui/artifacts/image_1/content", mime: "image/png", width: 1, height: 1, detail: "auto" },
   { type: "text", text: "After image" },
  ];
  const selected = pendingConversationSteers(data, "turn_active");
  expect(selected.map(item => item.steer_command_id)).toEqual(["steer_one"]);
  expect(selected[0]?.parts).toEqual(firstSteer(data).parts);
  const html = render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} />, { steers: data, queue: queue([]) });
  expect(html).toContain('state-chip">2</span>');
  expect(html.indexOf("Before image")).toBeLessThan(html.indexOf("After image"));
 });
 it("loads pending messages beyond delivered-history pages at one snapshot and refuses mixed snapshots", async () => {
  const first = steers();
  first.items[0] = { ...firstSteer(first), status: "applied" };
  first.page = { limit: 1, has_more: true, next_cursor: "next" };
  const next = steers();
  next.items[0] = { ...firstSteer(next), steer_command_id: "pending_last", status: "pending" };
  const params: unknown[] = [];
  const result = await readConversationSteerPages({ sessionId, conversationId }, undefined, async input => { params.push(input); return input.cursor ? next : first; });
  expect(pendingConversationSteers(result).map(item => item.steer_command_id)).toEqual(["pending_last"]);
  expect(params[1]).toMatchObject({ cursor: "next", snapshotEventSeq: 40 });
  await expect(readConversationSteerPages({ sessionId, conversationId }, undefined, async input => input.cursor ? { ...next, snapshot_event_seq: 41 } : first)).rejects.toThrow("queue changed");
 });

	it("discovers a committed replacement from its real Conversation input after local composer state is gone", () => {
		const page = buildFreshConversationPageFixture({
			sessionId,
			conversationId,
			title: "Recovery",
			status: "open",
			owner: {
				kind: "actor",
				actor_id: "actor_captain",
				actor_kind: "captain",
				lifecycle: "active",
			},
			now: "2026-09-12T00:00:00Z",
			messages: [
				{
					message_id: "replacement_input",
					kind: "user_input",
					content_preview: { text: "Replace current task" },
				},
			],
		});
		const item = page.recent_turns[0]?.input_item;
		if (!item) throw new Error("Missing fixture input");
		item.interrupt = interrupt();
		const html = render(
			<ConversationView
				sessionId={sessionId}
				conversation={page}
				openTab={() => undefined}
				showComposer={false}
			/>,
		);
		expect(html).toContain("Retry stopping");
		expect(html).toContain("View execution change");
		expect(html).toContain("Replace current task");
		expect(html).not.toContain("upload_token");
	});
	it("keeps historical Interrupt state readable without a mutation control", () => {
		const html = render(
			<InterruptCleanupControl
				sessionId={sessionId}
				interrupt={interrupt()}
				readOnly
			/>,
		);
		expect(html).toContain("replacement is waiting");
		expect(html).not.toContain("Retry stopping");
	});
	it("uses durable queue count and effective positions, with complete input actions", () => {
		const data = queue();
		data.pending_count = 42;
		data.page = { limit: 30, has_more: true, next_cursor: "cursor" };
		const html = render(
			<ConversationQueuePanel
				sessionId={sessionId}
				queueScope={queueScope}
				requestedBy={requestedBy}
			/>,
			{ queue: data },
		);
		expect(html).toContain('state-chip">42</span>');
		expect(html).toContain('captain-queue-position">1</span>');
		expect(html).not.toContain('captain-queue-position">41</span>');
		for (const label of [
			"Cancel",
			"Edit",
			"Run now",
			"Guide",
			"Hold queue",
			"Clear queue",
			"Load more",
		])
			expect(html).toContain(label);
		expect(html).not.toContain("Sending queued input");
	});
	it.each(["captain.send_message", "ainode.send_message"] as const)("shows a %s carrier's source count from delivery metadata, independent of its text", commandType => {
		const row = { ...inputRow("notice", 1), command_type: commandType, can_edit: false };
		const notice: ConversationQueuedInputDTO = {
			command_id: row.command_id, command_type: commandType, queue_scope: queueScope, queue_seq: 41, queue_position: 1,
			status: "queued", created_at: "now", updated_at: "now",
			item: {
				item_id: row.input_item_id, conversation_id: conversationId, item_ordinal: 9, item_kind: "user_input", artifact_refs: [], created_at: "now",
				body: { kind: "text", text: "original notice bodies", truncated: false, omitted_chars: 0, max_chars: 1000 },
				runtime_notice: { kind: "runtime_notice", commands: [{ notice_id: "notice_command", process_ref: "process_command", launching_operation_id: "tool_command" }], reminders: [], agents: [1, 2].map(id => ({ agent_spawn_id: `spawn_${id}`, child_actor_id: `actor_${id}`, child_conversation_id: `conversation_${id}`, child_turn_id: `turn_${id}`, child_status: "completed" as const })) },
			},
		};
		const html = render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} queuedInputs={[notice]} />, { queue: queue([row]), steers: { ...steers(), items: [], total_count: 0 } });
		expect(html).toContain("3 sources · Shell command ended · 2 Agent results");
		expect(html.match(/data-testid="queue-notice-sources"/g)).toHaveLength(1);
		expect(html).toContain('state-chip">1</span>');
		// Same text without matching durable Item identity must not claim a runtime source count.
		const unmatched = render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} queuedInputs={[{ ...notice, item: { ...notice.item, item_id: "some_other_item" } }]} />, { queue: queue([row]) });
		expect(unmatched).not.toContain("queue-notice-sources");
	});
	it("allows queue management while Session paused, but disables immediate execution", () => {
		const html = render(
			<ConversationQueuePanel
				sessionId={sessionId}
				queueScope={queueScope}
				requestedBy={requestedBy}
			/>,
			{ paused: true },
		);
		expect(buttons(html, "Run now")).toHaveLength(2);
		for (const button of buttons(html, "Run now"))
			expect(button).toContain("disabled");
		expect(buttons(html, "Guide")).toHaveLength(2);
		for (const button of buttons(html, "Guide"))
			expect(button).toContain("disabled");
		for (const button of buttons(html, "Cancel"))
			expect(button).not.toContain("disabled");
	});
	it("shows no Edit button for a queued runtime notice, says why, and keeps Edit for a person's own input", () => {
		const notice: Extract<QueueRowDTO, { kind: "input" }> = {
			...inputRow("notice", 1),
			can_edit: false,
			edit_unavailable_reason: "A runtime notice can be cancelled but not edited.",
			preview_parts: [{ type: "text", text: "Notice text" }],
		};
		const html = render(
			<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} />,
			{ queue: queue([notice, inputRow("own", 2)]) },
		);
		expect(buttons(html, "Edit")).toHaveLength(1);
		expect(html).toContain("A runtime notice can be cancelled but not edited.");
		expect(html).toContain('data-testid="queue-edit-unavailable"');
		// The notice still has its other controls (Cancel).
		expect(buttons(html, "Cancel")).toHaveLength(2);
	});
	it("does not give Graph queue items input editing or interrupt actions", () => {
		const data = queue([
			{
				kind: "graph_run",
				command_id: "graph_command",
				command_type: "graph.run",
				queue_seq: 9,
				effective_position: 1,
				created_at: "now",
				updated_at: "now",
				graph_id: "graph_one",
				graph_snapshot_id: "confirmed_one",
				can_edit: false,
			},
		]);
		data.queue_scope = "session:flow";
		const html = render(
			<ConversationQueuePanel
				sessionId={sessionId}
				queueScope="session:flow"
				requestedBy={requestedBy}
			/>,
			{ queue: data },
		);
		expect(html).toContain("confirmed_one");
		expect(html).toContain("Cancel");
		expect(buttons(html, "Edit")).toHaveLength(0);
		expect(buttons(html, "Run now")).toHaveLength(0);
		expect(buttons(html, "Guide")).toHaveLength(0);
	});
	it("keeps terminal guidance readable while removing management controls", () => {
		const html = render(
			<ConversationQueuePanel
				sessionId={sessionId}
				queueScope={queueScope}
				requestedBy={requestedBy}
				canManage={false}
			/>,
   { steers: steers(), queue: queue([]) },
		);
		expect(html).toContain("Keep this guidance after completion");
		expect(html).toContain("Task ended before this message was delivered");
		expect(html).not.toContain("Send");
		expect(html).not.toContain("Cancel");
	});
	it("allows explicit retarget only for undelivered guidance", () => {
		const current = render(
			<ConversationQueuePanel
				sessionId={sessionId}
				queueScope={queueScope}
				requestedBy={requestedBy}
			/>,
   { steers: steers(), queue: queue([]) },
		);
		expect(current).toContain("Send");
		const data = steers();
		data.items[0] = {
			...firstSteer(data),
			status: "applied",
			application: {
				event_seq: 31,
				model_call_id: "call",
				model_input_ordinal: 3,
				model_operation_status: "finished",
				model_outcome: "failure",
			},
		};
		const applied = render(
			<ConversationQueuePanel
				sessionId={sessionId}
				queueScope={queueScope}
				requestedBy={requestedBy}
			/>,
			{ steers: data, queue: queue([]) },
		);
		expect(applied).not.toContain("Send");
		expect(applied).not.toContain("Cancel");
		expect(applied).toBe("");
	});
	it("does not present inclusion or interrupt acceptance as completed task work", () => {
		const steer = firstSteer(steers());
		expect(steerStatusText({ ...steer, status: "applied" })).toContain(
			"Included in a model request",
		);
		const accepted = commandResultDTOSchema.parse({
			status: "accepted",
			command_id: "command",
			command_type: "turn.interrupt_and_run",
		});
		expect(inputCommandReceipt("run_now", accepted)).toContain("Stopping");
		expect(inputCommandReceipt("steer", accepted)).toContain("Delivery");
	});
	it("keeps a single normal Send in the composer even when active execution targets differ", () => {
		const data = queue();
		data.execution_target = {
			...target,
			kind: "ainode",
			expected_node_run_id: "different_node",
		};
		const guidance = steers();
		guidance.execution_target = {
			...target,
			kind: "ainode",
			expected_node_run_id: "different_node",
		};
		const html = render(
			<ConversationInputComposer
				sessionId={sessionId}
				target={{ kind: "ainode", conversationId, nodeRunId: "owned_node" }}
				requestedBy={{ actor_id: "actor_captain" }}
			/>,
			{ queue: data, steers: guidance },
		);
		expect(html).not.toContain('type="radio"');
		expect(html).not.toContain("Send as");
		expect(html).not.toContain("Guide current task");
		expect(html).not.toContain("Run now");
		expect(buttons(html, "Send")).toHaveLength(1);
		expect(html).toContain("Attach images");
		expect(html).toContain('aria-label="Write a message or paste an image"');
		expect(html).not.toContain("Paste an image into your message");
	});
	it("enables queued Guide only for a matching active conversation capability", () => {
		const node = (
			<ConversationQueuePanel
				sessionId={sessionId}
				queueScope={queueScope}
				requestedBy={requestedBy}
			/>
		);
		for (const button of buttons(render(node), "Guide"))
			expect(button).not.toContain("disabled");
		for (const guideTarget of [
			undefined,
			{ available: false, reason: "target_unavailable" } as const,
			{ ...target, conversation_id: "other" },
		]) {
			const data = queue();
			data.guide_target = guideTarget;
			for (const button of buttons(render(node, { queue: data }), "Guide"))
				expect(button).toContain("disabled");
		}
	});
	it("renders Session control from the real sequence state and fails closed when missing", () => {
		const session = {
			status: "ok", kind: "session", session_id: sessionId, session_status: "open", graphs: [],
			execution_control: { status: "pausing", control_sequence: 7 },
			active_flow_run_ids: [], active_flow_runs: [],
			recovery: { needs_recovery: false, recovery_flow_run_ids: [], interrupted_flow_run_ids: [] },
		} as SessionPageDTO;
		const pausing = render(
			<SessionExecutionControl sessionId={sessionId} session={session} />,
		);
		expect(buttons(pausing, "Continue Session")).toHaveLength(1);
		expect(buttons(pausing, "Pause Session")).toHaveLength(0);
		const unavailable = render(
			<SessionExecutionControl sessionId={sessionId} />,
		);
		expect(buttons(unavailable, "Continue Session")[0]).toContain("disabled");
	});
});

function interrupt(): TurnInterruptSummaryDTO {
	return {
		command_type: "turn.interrupt_and_run",
		conversation_id: conversationId,
		old_turn_id: "old_turn",
		replacement_turn_id: "replacement",
		input_command_id: "interrupt_command",
		input_item_id: "replacement_input",
		interrupt_command_id: "interrupt_command",
		transition_event_seq: 17,
		cleanup: {
			status: "retry_required",
			required_event_seq: 18,
			failure_codes: ["resource_still_active"],
		},
	};
}

it("shows the report attachment and server refusal reason instead of Guide for a queued report", () => {
 const row=inputRow("report",1); row.can_edit=false; row.preview_parts=[{type:"restart_report",report_ids:[42],analysis_only:false,text:"Frozen report",snapshot_event_seq:45,execution_epoch_id:"epoch",omitted_count:0,members:[]}];
 const html=render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} />, {queue:queue([row])});
 expect(buttons(html,"Guide")).toHaveLength(0); expect(buttons(html,"Run now")).toHaveLength(1);
 expect(html).toContain("restart_report_requires_new_turn"); expect(html).toContain("A reopen report must start a new Turn as a new message. Wait for it to reach the front of the queue, or choose Run now."); expect(html).toContain("Frozen report");
});


it("uses Queue's frozen report parts without a matching Conversation window or a stale Conversation preview", () => {
 const row=inputRow("normalized_report",43);
 row.preview_parts=[{type:"text",text:"Before queued report"},{type:"restart_report",report_ids:[42],analysis_only:false,text:"Frozen Queue snapshot",snapshot_event_seq:45,execution_epoch_id:"epoch",omitted_count:0,members:[]},{type:"text",text:"After queued report"}];
 const stale: ConversationQueuedInputDTO={command_id:row.command_id,command_type:"captain.send_message",queue_scope:queueScope,queue_seq:row.queue_seq,queue_position:43,status:"queued",created_at:"now",updated_at:"now",item:{item_id:row.input_item_id,conversation_id:conversationId,item_ordinal:43,item_kind:"user_input",artifact_refs:[],created_at:"now",body:{kind:"text",text:"Stale preview",parts:[{type:"restart_report",report_ids:[42],analysis_only:false,text:"Stale Conversation snapshot",snapshot_event_seq:40,execution_epoch_id:"epoch",omitted_count:0,members:[]}],truncated:false,omitted_chars:0,max_chars:1000}}};
 for (const queuedInputs of [[],[stale]]) {
  const html=render(<ConversationQueuePanel sessionId={sessionId} queueScope={queueScope} requestedBy={requestedBy} queuedInputs={queuedInputs} />, {queue:queue([row]),steers:{...steers(),items:[],total_count:0}});
  expect(html).toContain("Frozen Queue snapshot");expect(html).not.toContain("Stale Conversation snapshot");
  expect(html).not.toMatch(/\bGuide<\/button>|\bEdit<\/button>/);expect(html).toContain("A reopen report must start a new Turn as a new message. Wait for it to reach the front of the queue, or choose Run now.");
  expect(html.indexOf("Before queued report")).toBeLessThan(html.indexOf("Frozen Queue snapshot"));expect(html.indexOf("Frozen Queue snapshot")).toBeLessThan(html.indexOf("After queued report"));
 }
});
