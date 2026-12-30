import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
	TeammateReadDTO,
	ConversationPageDTO,
} from "../../../../../server";
import { serverPushSchema, type ServerPush } from "../../../../../core";
import { TeammateConversationPanel } from "../../../../../webUI/conversations/pageTeammateConversation";
import { openTeammateConversationTab } from "../../../../../webUI/navigation/openTab";
import { liveReadInvalidations } from "../../../../../webUI/data/liveInvalidation";
import { qk } from "../../../../../webUI/data/queryKeys";
import { modelSelectionQueryKey } from "../../../../../webUI/settings/modelSelectionClient";

const session = "session_teammate";
const teammateId = "program_writer";
const created = "2026-09-22T00:00:00.000Z";

describe("Teammate conversation navigation", () => {
	it("displays the exact runtime selection without relabeling definition defaults", () => {
		const client = new QueryClient();
		const data = teammate("active_conversation");
		if (data.status !== "ok") throw Error("Invalid fixture");
		const definition = { status: "available" as const, source: "current_configuration" as const, scope: "agent" as const, provider_id: "openai", model_id: "definition-only-model", reasoning_effort: "high", effort_source: "teammate" as const };
		data.teammate.model_selection = definition;
		client.setQueryData(qk.teammate(session, teammateId), data);
		client.setQueryData(qk.conversation(session, "active_conversation", "window:all"), conversation("active_conversation", "Current task"));
		client.setQueryData(modelSelectionQueryKey({ sessionId: session, conversationId: "active_conversation" }), {
			...definition, model_id: "runtime-only-model", control: { session_id: session, conversation_id: "active_conversation", revision: 1, model_id: "runtime-only-model", reasoning_effort: null, inherited: { provider_id: "openai", model_id: definition.model_id, reasoning_effort: "high", effort_source: "teammate" }, editable: true },
		});
		try {
			const html = render(client);
			expect(html).toContain("runtime-only-model");
			expect(html).not.toContain("definition-only-model");
			expect(html).toContain('aria-label="Change provider, model and reasoning effort for this conversation"');
			expect(data.teammate.model_selection).toBe(definition);
		} finally { client.clear(); }
	});
	// S9 step 7: a Teammate's direct chat Turn that a restart cut off is resumed from its own conversation, beside its Send box.
	it("offers Resume beside the Teammate's Send box for the exact retryable interrupted Turn, and says what waits behind it", () => {
		const client = new QueryClient();
		client.setQueryData(qk.teammate(session, teammateId), teammate("cut_off"));
		const page = conversation("cut_off", "Cut off task");
		page.recent_turns[0]!.status = "interrupted";
		page.pending_resume = { source_turn_id: "turn", retryable_event_seq: 40, epoch_id: undefined, exit_kind: undefined, had_work: false, boundary_kind: "model", can_resume: true, can_abandon: true, blockers: [] };
		page.queued_behind_resume_count = 2;
		client.setQueryData(qk.conversation(session, "cut_off", "window:all"), page);
		try {
			const html = render(client);
			const composer = html.slice(html.indexOf('<form class="composer ordered-conversation-composer agent-message-composer"'));
			expect(composer).toContain('data-control-action="resume"');
			expect(composer).toContain('data-turn-id="turn"');
			expect(composer).toContain('data-resume-route="agent-turns"');
			expect(composer).toContain('data-queued-behind-resume="2"');
			expect(composer).toContain("2 messages and notices are queued behind it.");
		} finally { client.clear(); }
	});

	// S9 review C1: a Run that began before the interruption can leave the Teammate in a node room; the reply is queued behind the
	// Resume, so the room's page must offer the Resume and say so.
	it("offers the same Resume in a node room, where the user's reply waits behind it", () => {
		const client = new QueryClient();
		client.setQueryData(qk.teammate(session, teammateId), teammate("in_room"));
		const page = conversation("in_room", "Room task");
		page.recent_turns[0]!.status = "interrupted";
		page.pending_resume = { source_turn_id: "turn", retryable_event_seq: 40, epoch_id: undefined, exit_kind: undefined, had_work: false, boundary_kind: "model", can_resume: true, can_abandon: true, blockers: [] };
		page.queued_behind_resume_count = 1;
		page.room = { flow_run_id: "flow_1", node_run_id: "node_1", graph_node_id: "node", state: "waiting_reply" } as ConversationPageDTO["room"];
		client.setQueryData(qk.conversation(session, "in_room", "window:all"), page);
		try {
			const html = render(client);
			expect(html).toContain('data-control-action="resume"');
			expect(html).toContain('data-resume-route="agent-turns"');
			expect(html).toContain("1 message or notice is queued behind it.");
		} finally { client.clear(); }
	});

	it("offers no Resume when nothing is retryable, or while a newer Turn is working", () => {
		const client = new QueryClient();
		client.setQueryData(qk.teammate(session, teammateId), teammate("not_cut_off"));
		client.setQueryData(qk.conversation(session, "not_cut_off", "window:all"), conversation("not_cut_off", "Plain task"));
		client.setQueryData(qk.teammate(session, teammateId), teammate("busy"));
		const busy = conversation("busy", "Busy task");
		busy.retryable_interrupted_turn_id = "turn_older";
		busy.recent_turns[0]!.status = "running";
		client.setQueryData(qk.conversation(session, "busy", "window:all"), busy);
		try {
			expect(render(client)).not.toContain('data-control-action="resume"');
			client.setQueryData(qk.teammate(session, teammateId), teammate("not_cut_off"));
			expect(render(client)).not.toContain('data-control-action="resume"');
		} finally { client.clear(); }
	});

	it("uses one named Teammate tab, distinct from the definition manager", () => {
		const tab = openTeammateConversationTab(teammateId, "Program Writer");
		expect(tab).toMatchObject({
			kind: "teammate",
			teammateId: teammateId,
			title: "Program Writer",
		});
		expect(tab.id).not.toBe("teammates");
		expect(openTeammateConversationTab(teammateId, "Renamed Writer").id).toBe(
			tab.id,
		);
		expect(openTeammateConversationTab("reviewer", "Reviewer").id).not.toBe(
			tab.id,
		);
	});

	it("opens the selected real conversation and keeps editing and unrelated history out", () => {
		const client = new QueryClient();
		const data = teammate("active_conversation");
		if (data.status !== "ok") throw Error("Invalid fixture");
		data.teammate.participation.last_turn = {
			turn_id: "other_turn",
			conversation_id: "other_conversation",
			status: "failed",
			turn_ordinal: 1,
			created_at: created,
		};
		client.setQueryData(qk.teammate(session, teammateId), data);
		client.setQueryData(
			qk.conversation(session, "active_conversation", "window:all"),
			conversation("active_conversation", "Actual Godot task"),
		);
		client.setQueryData(
			qk.conversation(session, "other_conversation", "window:all"),
			conversation("other_conversation", "Unrelated task"),
		);
		try {
			const html = render(client);
			expect(html).toContain("Program Writer");
			expect(html).toContain("Actual Godot task");
			expect(html).toContain('placeholder="Message this Agent"');
			for (const absent of [
				"Unrelated task",
				"Teammate definitions",
				"Save",
				"View delegated conversation",
				">failed<",
			])
				expect(html).not.toContain(absent);
			client.setQueryData(
				qk.teammate(session, teammateId),
				teammate("other_conversation"),
			);
			const next = render(client);
			expect(next).toContain("Unrelated task");
			expect(next).not.toContain("Actual Godot task");
		} finally {
			client.clear();
		}
	});

	it("keeps cached transcript visible with a warning and retry when a conversation refresh fails", () => {
		const client = new QueryClient();
		client.setQueryData(
			qk.teammate(session, teammateId),
			teammate("read_failure"),
		);
		client.setQueryData(
			qk.conversation(session, "read_failure", "window:all"),
			conversation("read_failure", "Last available task"),
		);
		const query = client
			.getQueryCache()
			.find({
				queryKey: qk.conversation(session, "read_failure", "window:all"),
				exact: true,
			});
		if (!query) throw Error("Missing cached conversation");
		query.setState({
			error: new Error("Connection lost"),
			status: "error",
			fetchStatus: "idle",
		});
		try {
			const html = render(client);
			expect(html).toContain("Last available task");
			expect(html).toContain("Reload failed; showing last available data.");
			expect(html).toContain("Reload data");
		} finally {
			client.clear();
		}
	});

	it("peeks at Description and Prompt from the header without opening the manager", () => {
		const client = new QueryClient();
		client.setQueryData(qk.teammate(session, teammateId), teammate("active_conversation"));
		client.setQueryData(qk.conversation(session, "active_conversation", "window:all"), conversation("active_conversation", "Current task"));
		try {
			const html = render(client);
			for (const field of ["description", "prompt"]) {
				expect(html).toContain(`class="teammate-definition-peek" data-field="${field}" data-open="false"`);
				expect(html).toContain(`<section id=`);
				expect(html).toContain(`class="teammate-definition-peek-popover" aria-label="Teammate ${field}" tabindex="0" hidden=""`);
			}
			expect(html).toContain(">Description</button>");
			expect(html).toContain(">Prompt</button>");
			expect(html.match(/aria-expanded="false"/g)?.length).toBeGreaterThanOrEqual(2);
			expect(html).toContain("Writes programs");
			expect(html).toContain('<pre class="teammate-definition-peek-text">Private definition text</pre>');
			expect(html).toContain("Click to pin");
			expect(html).not.toContain("Teammate definitions");
			expect(html).not.toContain('placeholder="Persona and operating instructions"');
		} finally { client.clear(); }
	});

	it("says when a Teammate has no description or prompt instead of showing an empty popover", () => {
		const client = new QueryClient();
		const data = teammate();
		if (data.status !== "ok") throw Error("Invalid fixture");
		data.teammate.description = "   ";
		data.teammate.prompt = "";
		client.setQueryData(qk.teammate(session, teammateId), data);
		try {
			const html = render(client);
			expect(html).toContain("This Teammate has no description.");
			expect(html).toContain("This Teammate has no prompt.");
			expect(html).not.toContain("teammate-definition-peek-text");
		} finally { client.clear(); }
	});

	it("offers direct chat for an unused Teammate before its Conversation exists", () => {
		const client = new QueryClient();
		client.setQueryData(qk.teammate(session, teammateId), teammate());
		try {
			const html = render(client);
			expect(html).toContain("No conversation yet.");
			expect(html).not.toContain("Teammate definitions");
			expect(html).toContain("textarea");
			expect(html).toContain("Attach images");
			expect(html).toContain("Message Program Writer");
			// An unused Teammate has no Conversation occupancy to read, and needs no separate tree read.
			expect(client.getQueryCache().getAll().map((query) => JSON.stringify(query.queryKey)).filter((key) => key.includes("conversation"))).toEqual([]);
			expect(client.getQueryCache().getAll()).toHaveLength(1);
		} finally {
			client.clear();
		}
	});

	it("does not borrow another Teammate or Session when the definition is missing", () => {
		const client = new QueryClient();
		client.setQueryData(
			qk.teammate("other_session", teammateId),
			teammate("old"),
		);
		client.setQueryData(qk.teammate(session, teammateId), {
			status: "not_found",
			session_id: session,
			teammate_id: teammateId,
		});
		try {
			expect(render(client)).toContain("This page is not available.");
			expect(render(client)).not.toContain("Program Writer");
		} finally {
			client.clear();
		}
	});

	it.each([
		"element_tree",
		"conversation_page",
		"conversation_turn",
		"message",
	] as const)(
		"refreshes Teammate selection on %s within the owning Session",
		(kind) => {
			const hint = {
				kind,
				session_id: session,
				...(kind !== "element_tree"
					? { conversation_id: "new_conversation" }
					: {}),
				...(kind === "conversation_turn" ? { turn_id: "turn" } : {}),
				...(kind === "message" ? { message_id: "message" } : {}),
			};
			const push = serverPushSchema.parse({
				kind: "target_updated",
				session_id: session,
				server_message_id: "push",
				sent_at: created,
				latest_event_seq: 10,
				affected_targets: [],
				read_model_hints: [hint],
			}) as Extract<ServerPush, { kind: "target_updated" }>;
			expect(liveReadInvalidations(push, session)).toContainEqual({
				queryKey: ["read", session, "teammate"],
				exact: false,
			});
			expect(liveReadInvalidations(push, "other_session")).toEqual([]);
		},
	);
});

function render(client: QueryClient) {
	return renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client },
			createElement(TeammateConversationPanel, {
				sessionId: session,
				teammateId: teammateId,
				openTab: () => undefined,
			}),
		),
	);
}
function teammate(conversationId?: string): TeammateReadDTO {
	return {
		status: "ok",
		session_id: session,
		teammate: {
			schema_version: 1,
			teammate_id: teammateId,
			name: "Program Writer",
			description: "Writes programs",
			definition_hash: "definition",
			project_relative_path: ".nimblings/teammates/program_writer.md",
			prompt: "Private definition text",
			participation: {
				actor_count: conversationId ? 1 : 0,
				conversation_count: conversationId ? 1 : 0,
				open_conversation_count: conversationId ? 1 : 0,
				turn_count: 0,
				active_turn_count: 0,
			},
			...(conversationId
				? {
						runtime_actor: {
							actor_id: "writer_actor",
							actor_kind: "teammate" as const,
							lifecycle: "active" as const,
							primary_conversation_id: conversationId,
							created_at: created,
							updated_at: created,
						},
					}
				: {}),
		},
	};
}
function conversation(id: string, text: string): ConversationPageDTO {
	const target = {
		kind: "conversation" as const,
		session_id: session,
		conversation_id: id,
	};
	const owner = {
		kind: "actor" as const,
		actor_id: "writer_actor",
		actor_kind: "teammate" as const,
		teammate_id: teammateId,
		lifecycle: "active" as const,
	};
	return {
		status: "ok",
		kind: "conversation",
		session_id: session,
		conversation_id: id,
		title: "",
		conversation_status: "open",
		target_ref: target,
		read_model_hints: [],
		related_refs: [],
		conversation: {
			conversation_id: id,
			owner,
			title: "",
			status: "open",
			created_at: created,
			target_ref: target,
		},
		recent_turns: [
			{
				turn_id: "turn",
				conversation_id: id,
				turn_ordinal: 1,
				status: "completed",
				actor: owner,
				input_item_id: "input",
				retry_captain_turn_id: "turn",
				retry_ordinal: 0,
				ready_event_seq: 1,
				created_at: created,
				target_ref: {
					kind: "conversation_turn",
					session_id: session,
					conversation_id: id,
					turn_id: "turn",
				},
				dependencies: [],
				items: [
					{
						item_id: "input",
						conversation_id: id,
						item_ordinal: 1,
						item_kind: "user_input",
						artifact_refs: [],
						created_at: created,
						body: {
							kind: "text",
							text,
							truncated: false,
							omitted_chars: 0,
							max_chars: text.length,
						},
					},
				],
			},
		],
		queued_inputs: [],
		pending_input_requests: [],
		has_older_turns: false,
		has_more_queued_inputs: false,
		limits: { turns: 20, queued_inputs: 30, item_preview_chars: 1000 },
	};
}
