import { CaptainTurnControls, captainTurnControlCommandTarget } from "../../../../../webUI/conversations/captainTurnControls";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ConversationPageDTO } from "../../../../../server";
import type { ConversationTurnStatus } from "../../../../../storage";
import { ConversationView, conversationViewIdentityKey } from "../../../../../webUI/conversations/conversationView";
import {
	createOptimisticConversationInput,
	optimisticConversationInputAcknowledged,
	optimisticConversationStorageKey,
	readStoredOptimisticConversationInputs,
	writeStoredOptimisticConversationInputs,
} from "../../../../../webUI/conversations/pageConversationTranscript";

describe("ConversationView exact identity owner", () => {
	it.each(["foreground", "background"] as const)("labels embedded %s spawn work as a Task, keeping its completed state in the parent", mode => {
		const value = page("session_tasks", "conversation_child", "completed");
		const task = value.recent_turns[0]!;
		task.node_run_id = "inherited_node_context";
		task.node_ref = { flow_run_id: "flow_parent", graph_node_id: "node_parent", node_label: "Caller AINode" };
		task.delegation = { parent_turn_id: "parent_turn", parent_conversation_id: "conversation_captain", parent_actor_kind: "captain", parent_label: "Captain agent", spawn_operation_id: "spawn_task", mode, result_returned_at: "2026-11-23T00:00:03Z" } as NonNullable<typeof task.delegation>;
		const html = render(value, undefined, true);
		expect(html).toContain('class="conversation-delegation-label"');
		expect(html).toContain(` · ${mode}`);
		expect(html).not.toContain('class="conversation-segment-label"');
		expect(html).not.toContain('conversation-delegation-footer');
		expect(html).not.toContain('Result returned');
	});
	it.each([1, 2])("labels task %s according to the actual delegation order", number => {
		const value = page("session_tasks", "conversation_nimbling", "completed");
		const owner = { kind: "actor" as const, actor_id: "actor_nimbling", actor_kind: "nimbling" as const, lifecycle: "active" as const };
		value.conversation.owner = owner;
		const task = value.recent_turns[0]!;
		task.actor = owner;
		task.input_item = item(value.conversation_id, task.input_item_id!, "assigned_task");
		task.delegation = { parent_turn_id: "parent_turn", parent_conversation_id: "conversation_captain", parent_actor_kind: "captain", parent_label: "Captain agent", spawn_operation_id: "spawn_task", task_number: number };
		const html = render(value);
		expect(html).toContain(`Task ${number}`);
		expect(html.includes("same Nimbling")).toBe(number > 1);
	});

	it("changes the hook-bearing child key across Conversation, Session and panel identity", () => {
		const a = page("session_a", "conversation_a", "running");
		const b = page("session_a", "conversation_b", "running");
		const otherSession = page("session_b", "conversation_a", "running");
		const keys = [a, b, a, otherSession].map(
			(conversation) =>
				(
					ConversationView({
						sessionId: conversation.session_id,
						conversation,
						openTab: () => undefined,
					}) as ReactElement
				).key,
		);
		expect(keys).toEqual([
			conversationViewIdentityKey("session_a", "conversation_a"),
			conversationViewIdentityKey("session_a", "conversation_b"),
			conversationViewIdentityKey("session_a", "conversation_a"),
			conversationViewIdentityKey("session_b", "conversation_a"),
		]);
		expect(new Set(keys)).toHaveLength(3);
	});

	it("keeps A→B→A storage, identical bodies and durable acknowledgement exact", () => {
		const storage = memoryStorage();
		const first = { ...createOptimisticConversationInput("IDENTICAL BODY"), acceptedCommandId: "command_a", acceptedItemId: "item_a" };
		const second = { ...createOptimisticConversationInput("IDENTICAL BODY"), acceptedCommandId: "command_b", acceptedItemId: "item_b" };

		writeStoredOptimisticConversationInputs(
			"session_a",
			"conversation_a",
			[first],
			storage,
		);
		expect(storage.getItem(key("session_a", "conversation_b"))).toBeNull();
		writeStoredOptimisticConversationInputs(
			"session_a",
			"conversation_b",
			[second],
			storage,
		);
		expect(
			readStoredOptimisticConversationInputs(
				"session_a",
				"conversation_a",
				storage,
			),
		).toEqual([first]);
		expect(
			readStoredOptimisticConversationInputs(
				"session_a",
				"conversation_b",
				storage,
			),
		).toEqual([second]);
		expect(
			optimisticConversationInputAcknowledged(first, {
				...page("session_a", "conversation_a", "completed"),
				recent_turns: [
					{
						...turn("conversation_a", "completed"),
						input_item: item("conversation_a", "item_a", "command_a"),
					},
				],
				has_older_turns: true,
				has_more_queued_inputs: true,
			}),
		).toBe(true);
		expect(
			optimisticConversationInputAcknowledged(first, {
				...page("session_a", "conversation_b", "completed"),
				has_older_turns: true,
				has_more_queued_inputs: true,
			}),
		).toBe(false);
	});
});

describe("Teammate current work source", () => {
	it.each(["foreground", "background"] as const)("uses exact %s delegation even with inherited node context", mode => {
		const current = teammatePage("waiting_tool");
		const task = current.recent_turns[0]!;
		task.node_run_id = "inherited";
		task.node_ref = { flow_run_id: "flow", graph_node_id: "caller", node_label: "Caller" };
		task.delegation = { parent_turn_id: "parent", parent_conversation_id: "parent_conversation", parent_actor_kind: "teammate", parent_label: "Reviewer", spawn_operation_id: "spawn", mode };
		expect(headerStatus(render(current))).toBe(`Task from Reviewer · ${mode} · running`);
	});
	it("keeps direct chat distinct and ignores completed history and later queued turns", () => {
		const current = teammatePage("running");
		current.recent_turns.push({ ...current.recent_turns[0]!, turn_id: "later_queued", status: "queued" });
		expect(headerStatus(render(current))).toBe("Conversation · running");
		current.recent_turns = [ { ...current.recent_turns[0]!, status: "completed" } ];
		expect(headerStatus(render(current))).toBe("Idle");
	});
	it.each(["questionnaire", "waiting_reply", "interrupting"] as const)("keeps the actual node occupancy after its Turn ends (%s)", state => {
		const current = teammatePage("completed");
		current.recent_turns[0]!.node_run_id = "node_run";
		current.recent_turns[0]!.node_ref = { flow_run_id: "flow", graph_node_id: "node", node_label: "Catalog check", graph_name: "Release audit" } as NonNullable<ConversationPageDTO["recent_turns"][number]["node_ref"]>;
		current.room = { graph_id: "graph", graph_version_id: "snapshot", flow_run_id: "flow", graph_node_id: "node", node_run_id: "node_run", node_label: "Catalog check", state };
		const reason = state === "questionnaire" ? "Waiting for your answer" : state === "interrupting" ? "Interrupting…" : "Waiting for your reply";
		expect(headerStatus(render(current))).toBe(`AINode · Release audit / Catalog check · ${reason}`);
	});
	it("reads live work while an older transcript remains visible, and clears it when closed", () => {
		const held = teammatePage("running"), current = teammatePage("paused");
		current.recent_turns[0]!.delegation = { parent_turn_id: "parent", parent_conversation_id: "captain", parent_actor_kind: "captain", parent_label: "Captain agent", spawn_operation_id: "spawn", mode: "background" };
		expect(headerStatus(render(held, current))).toBe("Task from Captain · background · paused");
		current.conversation.status = "closed";
		expect(headerStatus(render(held, current))).toBe("Closed");
	});
});

function teammatePage(status: ConversationTurnStatus): ConversationPageDTO {
	const value = page("session_work", "conversation_teammate", status);
	value.conversation.owner = { kind: "actor", actor_id: "worker", actor_kind: "teammate", teammate_id: "worker", lifecycle: "active" };
	value.recent_turns[0]!.actor = value.conversation.owner;
	return value;
}
function headerStatus(html: string): string {
	return html.match(/class="conversation-header-status"[^>]*>(.*?)<\/div>/s)![1]!.replace(/<[^>]*>/g, "");
}

describe("Captain Conversation control-state mapping", () => {
	it("uses current control state while a disconnected historical window remains visible", () => {
		const held = page("session_controls", "conversation_controls", "running");
		const current = page("session_controls", "conversation_controls", "completed");
		const html = render(held, current);
		expect(html).not.toContain("captain-turn-controls");
		const newlyActive = page("session_controls", "conversation_controls", "waiting_tool");
		expect(render(held, newlyActive)).not.toContain("captain-turn-controls");
		// The left-hand Captain controls no longer carry a Stop: an active Turn leaves nothing to render there.
		expect(renderControls(newlyActive)).toBe("");
	});

	it("replaces held pending-input actions with the current request", () => {
		const held = page("session_controls", "conversation_controls", "waiting_input");
		const request = (id: string) => ({
			input_request_id: id, source_kind: "tool", status: "pending" as const,
			has_prompt: true, has_answer: false as const, created_at: "2026-09-25T00:00:00Z",
			prompt_preview: { text: id, truncated: false, omitted_chars: 0, max_chars: 100 },
		});
		held.pending_input_requests = [request("obsolete request")];
		const current = page("session_controls", "conversation_controls", "waiting_input");
		current.pending_input_requests = [request("current request")];
		const html = render(held, current);
		expect(html).not.toContain("obsolete request");
		expect(html).toContain("current request");
	});

	it.each(["queued", "running", "pausing", "waiting_input", "waiting_agent", "waiting_tool", "paused"] as const)(
		"renders no Captain Stop or Pause outside the Send box for %s",
		(status) => {
			const html = renderControls(page("session_controls", "conversation_controls", status));
			expect(html).toBe("");
			expect(html).not.toContain('data-control-action="stop"');
		},
	);

	it.each(["completed", "failed", "cancelled"] as const)(
		"renders no controls for terminal %s",
		(status) => {
			const html = renderControls(
				page("session_controls", "conversation_controls", status),
			);
			expect(html).not.toContain("captain-turn-controls");
		},
	);

	it("shows Resume only for the exact retryable interrupted Turn", () => {
		const withoutRetry = page(
			"session_controls",
			"conversation_controls",
			"interrupted",
		);
		expect(renderControls(withoutRetry)).not.toContain("captain-turn-controls");
		const retryable = {
			...withoutRetry,
			pending_resume: { source_turn_id: "turn_interrupted", retryable_event_seq: 40, epoch_id: undefined, exit_kind: undefined, had_work: false, boundary_kind: "model", can_resume: true, can_abandon: true, blockers: [] } as ConversationPageDTO["pending_resume"],
		};
		const html = renderControls(retryable);
		expect(html).toContain('data-control-action="resume"');
		expect(html).not.toContain('data-control-action="stop"');
	});

	it.each(["pause", "continue", "resume"] as const)(
		"targets exact Session/Conversation/Turn for %s",
		(action) => {
			expect(
				captainTurnControlCommandTarget(
					{
						sessionId: "session_exact",
						conversationId: "conversation_exact",
						turnId: "turn_exact",
						actorId: "actor_exact",
					},
					action,
				),
			).toEqual({
				sessionId: "session_exact",
				conversationId: "conversation_exact",
				turnId: "turn_exact",
				action,
				requestedBy: {
					actor_id: "actor_exact",
					conversation_id: "conversation_exact",
				},
			});
		},
	);
});

describe("Interrupt beside Captain's Send box", () => {
	const SENTENCE = "Stops this reply and what it is waiting for in the foreground. Background commands, background agents, reminders and FlowRuns keep running.";
	const controlRow = (html: string) => html.match(/<div class="input-control-row">[\s\S]*?<\/form>/)?.[0] ?? "";
	const interruptButton = (html: string) => controlRow(html).match(/<button[^>]*conversation-interrupt-button[^>]*>[\s\S]*?<\/button>/)?.[0];

	it("sits in the Send row before Send, names the exact Turn and says what it leaves running", () => {
		const captainPage = page("session_controls", "conversation_controls", "running");
		captainPage.turn_interrupt = { available: true, expected_turn_id: "turn_running" };
		const html = render(captainPage);
		const row = controlRow(html);
		const button = interruptButton(html);
		expect(button).toBeDefined();
		expect(button).toContain('data-interrupt-turn-id="turn_running"');
		expect(button).toContain(SENTENCE);
		expect(button).not.toContain("disabled");
		expect(row.indexOf("conversation-interrupt-button")).toBeGreaterThan(-1);
		expect(row.indexOf("conversation-interrupt-button")).toBeLessThan(row.indexOf('type="submit"'));
	});

	it("shows no Interrupt beside Captain's Send box when nothing is replying", () => {
		// with no reply to interrupt the button is gone, not greyed out.
		const captainPage = page("session_controls", "conversation_controls", "completed");
		captainPage.turn_interrupt = { available: false, reason: "interrupt_turn_unavailable" };
		const html = render(captainPage);
		expect(interruptButton(html)).toBeUndefined();
		expect(controlRow(html)).not.toContain("Nothing is replying right now.");
	});

	it.each([
		["interrupt_recovery_required", "Resume the interrupted work first."],
		["interrupt_cleanup_pending", "A previous interruption is still cleaning up."],
	])("is greyed out with its reason as tooltip and accessible text when unavailable (%s)", (reason, text) => {
		const captainPage = page("session_controls", "conversation_controls", "completed");
		captainPage.turn_interrupt = { available: false, reason };
		const html = render(captainPage);
		const button = interruptButton(html);
		expect(button).toContain("disabled");
		expect(button).not.toContain("data-interrupt-turn-id");
		expect(controlRow(html)).toContain(text);
	});

	it("stays pressable for Captain while the Session is paused, as the read model says", () => {
		const captainPage = page("session_controls", "conversation_controls", "waiting_tool");
		captainPage.turn_interrupt = { available: true, expected_turn_id: "turn_waiting_tool" };
		expect(interruptButton(render(captainPage))).not.toContain("disabled");
	});

	it("shows the Resume of an interrupted reply beside Send, not in the Session controls", () => {
		const captainPage = { ...page("session_controls", "conversation_controls", "interrupted"), pending_resume: { source_turn_id: "turn_interrupted", retryable_event_seq: 40, epoch_id: undefined, exit_kind: undefined, had_work: false, boundary_kind: "model", can_resume: true, can_abandon: true, blockers: [] } as ConversationPageDTO["pending_resume"] };
		captainPage.turn_interrupt = { available: false, reason: "interrupt_recovery_required" };
		const html = render(captainPage);
		const row = controlRow(html);
		expect(row).toContain('data-control-action="resume"');
		expect(row.indexOf('data-control-action="resume"')).toBeLessThan(row.indexOf('type="submit"'));
		expect(row).not.toContain('data-control-action="stop"');
		// Without a retryable interrupted Turn there is no Resume at all.
		const plain = page("session_controls", "conversation_controls", "completed");
		plain.turn_interrupt = { available: false, reason: "interrupt_turn_unavailable" };
		expect(controlRow(render(plain))).not.toContain('data-control-action="resume"');
	});

	it("puts no Stop on a tool call row", () => {
		const captainPage = page("session_controls", "conversation_controls", "waiting_tool");
		captainPage.turn_interrupt = { available: true, expected_turn_id: "turn_waiting_tool" };
		captainPage.recent_turns[0]!.items = [{
			item_id: "item_tool_call", conversation_id: "conversation_controls", item_ordinal: 2, item_kind: "tool_call",
			body: { kind: "text", text: "sleep 100", truncated: false, omitted_chars: 0, max_chars: 100 }, artifact_refs: [],
			tool: { tool_invocation_id: "tool_running", tool_id: "tool:shell.exec", operation_status: "running" },
			created_at: "2026-09-02T12:00:01.000Z",
		} as unknown as ConversationPageDTO["recent_turns"][number]["items"][number]];
		const html = render(captainPage);
		const transcript = html.slice(0, html.indexOf('class="composer'));
		expect(transcript).toContain("tool_running");
		expect(transcript).not.toMatch(/Stop\s*<\/button>/);
		expect(transcript).not.toContain('data-control-action="stop"');
	});
});

function renderControls(value: ConversationPageDTO): string {
	return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><CaptainTurnControls sessionId={value.session_id} conversation={value} actorId="actor_captain" /></QueryClientProvider>);
}

function render(value: ConversationPageDTO, currentConversation?: ConversationPageDTO, metadataInParent = false): string {
	return renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client: new QueryClient() },
			createElement(ConversationView, {
				sessionId: value.session_id,
				conversation: value,
				currentConversation,
				metadataInParent,
				readStateUncertain: Boolean(currentConversation),
				openTab: () => undefined,
			}),
		),
	);
}

function page(
	sessionId: string,
	conversationId: string,
	status: ConversationTurnStatus,
): ConversationPageDTO {
	return {
		status: "ok",
		kind: "conversation",
		session_id: sessionId,
		conversation_id: conversationId,
		title: conversationId,
		conversation_status: "open",
		target_ref: {
			kind: "conversation",
			session_id: sessionId,
			conversation_id: conversationId,
		},
		read_model_hints: [],
		related_refs: [],
		conversation: {
			conversation_id: conversationId,
			owner: {
				kind: "actor",
				actor_id: "actor_captain",
				actor_kind: "captain",
				lifecycle: "active",
			},
			title: conversationId,
			status: "open",
			created_at: "2026-09-02T12:00:00.000Z",
			target_ref: {
				kind: "conversation",
				session_id: sessionId,
				conversation_id: conversationId,
			},
		},
		recent_turns: [turn(conversationId, status)],
		queued_inputs: [],
		pending_input_requests: [],
		has_older_turns: false,
		has_more_queued_inputs: false,
		limits: { turns: 40, queued_inputs: 40, item_preview_chars: 16_384 },
	};
}

function turn(conversationId: string, status: ConversationTurnStatus) {
	return {
		turn_id: `turn_${status}`,
		conversation_id: conversationId,
		turn_ordinal: 1,
		status,
		actor: {
			kind: "actor" as const,
			actor_id: "actor_captain",
			actor_kind: "captain" as const,
			lifecycle: "active" as const,
		},
		input_item_id: `item_${status}`,
		retry_captain_turn_id: `turn_${status}`,
		retry_ordinal: 0,
		ready_event_seq: 1,
		items: [],
		dependencies: [],
		target_ref: {
			kind: "conversation_turn" as const,
			session_id: "session_controls",
			conversation_id: conversationId,
			turn_id: `turn_${status}`,
		},
		created_at: "2026-09-02T12:00:00.000Z",
	};
}

function item(conversationId: string, itemId: string, commandId: string) {
	return {
		item_id: itemId,
		conversation_id: conversationId,
		item_ordinal: 1,
		item_kind: "user_input" as const,
		accepted_command_id: commandId,
		body: {
			kind: "text" as const,
			text: "IDENTICAL BODY",
			truncated: false,
			omitted_chars: 0,
			max_chars: 14,
		},
		artifact_refs: [],
		created_at: "2026-09-02T12:00:00.000Z",
	};
}

function key(sessionId: string, conversationId: string): string {
	return optimisticConversationStorageKey(sessionId, conversationId);
}

function memoryStorage() {
	const values = new Map<string, string>();
	return {
		getItem: (storageKey: string) => values.get(storageKey) ?? null,
		setItem: (storageKey: string, value: string) => {
			values.set(storageKey, value);
		},
		removeItem: (storageKey: string) => {
			values.delete(storageKey);
		},
	};
}
