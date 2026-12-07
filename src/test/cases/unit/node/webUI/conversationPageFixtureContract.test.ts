import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ConversationPageDTO } from "../../../../../server/conversations/conversationContracts";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";

describe("WebUI Conversation fixture contract", () => {
	it("builds and renders the Fresh DTO without deleted Conversation sections", () => {
		const page: ConversationPageDTO = buildFreshConversationPageFixture({
			sessionId: "session_fixture_contract",
			conversationId: "conversation_fixture_contract",
			title: "Fresh fixture transcript",
			status: "open",
			owner: {
				kind: "actor",
				actor_id: "actor_fixture_captain",
				actor_kind: "captain",
				lifecycle: "active",
			},
			now: "2026-09-02T03:00:00.000Z",
			messages: [
				{
					message_id: "item_fixture_input",
					kind: "user_input",
					content_preview: { text: "Applied fixture input" },
				},
				{
					message_id: "item_fixture_output",
					kind: "assistant_output",
					content_preview: { text: "Applied fixture output" },
				},
				{
					message_id: "item_fixture_queued",
					kind: "user_input",
					queue_status: "queued",
					queue_position: 0,
					content_preview: { text: "Queued fixture input" },
				},
			],
		});

		expect(page).toMatchObject({
			status: "ok",
			kind: "conversation",
			conversation: {
				conversation_id: "conversation_fixture_contract",
				owner: {
					kind: "actor",
					actor_id: "actor_fixture_captain",
					actor_kind: "captain",
					lifecycle: "active",
				},
				status: "open",
			},
			recent_turns: [
				{
					turn_ordinal: 1,
					input_item: {
						item_id: "item_fixture_input",
						item_kind: "user_input",
					},
					items: [
						{
							item_id: "item_fixture_output",
							item_kind: "assistant_output",
						},
					],
				},
			],
			queued_inputs: [
				{
					command_id: "command_item_fixture_queued",
					queue_position: 1,
					status: "queued",
					item: {
						item_id: "item_fixture_queued",
						accepted_command_id: "command_item_fixture_queued",
					},
				},
			],
		});
		expect(Object.keys(page).sort()).toEqual([
			"conversation",
			"conversation_id",
			"conversation_status",
			"has_more_queued_inputs",
			"has_older_turns",
			"kind",
			"limits",
			"pending_input_requests",
			"queued_inputs",
			"read_model_hints",
			"recent_turns",
			"related_refs",
			"session_id",
			"status",
			"target_ref",
			"title",
		]);

		const html = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: new QueryClient() },
				createElement(ConversationView, {
					sessionId: page.session_id,
					conversation: page,
					openTab: () => undefined,
					showComposer: false,
				}),
			),
		);
		expect(html).toContain("Applied fixture input");
		expect(html).toContain("Applied fixture output");
		expect(html).not.toContain('aria-label="Queued inputs"');
		expect(html).not.toContain("Queued fixture input");
	});

	it("seeds recovery as one interrupted exact Turn before queued successors", () => {
		const page = buildFreshConversationPageFixture({
			sessionId: "session_fixture_recovery",
			conversationId: "conversation_fixture_recovery",
			title: "Recovery fixture",
			status: "open",
			owner: {
				kind: "actor",
				actor_id: "actor_fixture_captain",
				actor_kind: "captain",
				lifecycle: "active",
			},
			now: "2026-09-02T03:10:00.000Z",
			messages: [
				{
					message_id: "item_recovery_queue_2",
					queue_status: "queued",
					queue_position: 0,
					content_preview: { text: "Second prompt" },
				},
				{
					message_id: "item_recovery_queue_3",
					queue_status: "queued",
					queue_position: 1,
					content_preview: { text: "Third prompt" },
				},
			],
			currentTurn: {
				turnId: "turn_recovery_interrupted",
				status: "interrupted",
				text: "First prompt",
				itemId: "item_recovery_shared_input",
			},
		});
		expect(page.recent_turns).toHaveLength(1);
		expect(page.recent_turns[0]).toMatchObject({
			turn_id: "turn_recovery_interrupted",
			status: "interrupted",
			input_item_id: "item_recovery_shared_input",
			input_item: {
				item_id: "item_recovery_shared_input",
				body: { kind: "text", text: "First prompt" },
			},
		});
		expect(page.queued_inputs.map((row) => row.item.body)).toEqual([
			expect.objectContaining({ text: "Second prompt" }),
			expect.objectContaining({ text: "Third prompt" }),
		]);
		expect(
			page.queued_inputs.some(
				(row) => row.item.item_id === "item_recovery_shared_input",
			),
		).toBe(false);
	});
});
