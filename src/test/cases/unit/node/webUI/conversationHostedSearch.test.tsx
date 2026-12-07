import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ConversationHostedSearchDTO } from "../../../../../server";
import { ConversationHostedSearchRow } from "../../../../../webUI/conversations/conversationHostedSearch";
import { buildConversationTranscript } from "../../../../../webUI/conversations/conversationTranscriptEntries";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";

describe("actual hosted web-search history", () => {
 it("places delivered user messages between earlier and later hosted activity at the same response boundary", () => {
  const data = page();
  const turn = data.recent_turns[0];
  if (!turn) throw new Error("Missing fixture Turn");
  turn.hosted_searches = [
   { ...search(), model_status: "finished", model_outcome: "failure", next_response_first_item_ordinal: 4 },
   { ...search(), model_call_id: "next_search", model_call_ordinal: 2, first_event_seq: 30, response_first_item_ordinal: 4 },
  ];
  const delivered = {
   item_id: "delivered", conversation_id: data.conversation_id, item_kind: "user_input" as const,
   item_ordinal: 1, applied_after_item_ordinal: 0, artifact_refs: [], created_at: data.conversation.created_at,
   body: { kind: "text" as const, text: "Use the updated query", truncated: false, omitted_chars: 0, max_chars: 21 },
   steer: { steer_command_id: "steer", input_item_id: "delivered", target_turn_id: turn.turn_id, status: "applied" as const, accepted_event_seq: 5, application: { event_seq: 20, model_call_id: "next_search", model_input_ordinal: 2, model_operation_status: "finished" as const } },
  };
  turn.applied_inputs = [delivered];
  turn.items = [{ ...delivered, item_id: "answer", item_kind: "assistant_output", item_ordinal: 4 }];
  const order = buildConversationTranscript(data).flatMap(row => row.kind === "hosted_search" ? [row.search.model_call_id] : row.id === "delivered" || row.id === "answer" ? [row.id] : []);
  expect(order).toEqual(["model_search", "delivered", "next_search", "answer"]);
 });

	it("updates one row by exact ModelCall/provider identity and retains it before the completed response", () => {
		const data = page();
		const turn = data.recent_turns[0];
		if (!turn) throw new Error("Missing fixture Turn");
		turn.active_model_call_id = "model_search";
		turn.hosted_searches = [search()];
		expect(
			buildConversationTranscript(data).filter(
				(row) => row.kind === "hosted_search",
			),
		).toHaveLength(1);
		turn.status = "completed";
		delete turn.active_model_call_id;
		turn.items = [
			{
				item_id: "answer",
				conversation_id: data.conversation_id,
				item_kind: "assistant_output",
				item_ordinal: 4,
				artifact_refs: [],
				created_at: data.conversation.created_at,
				body: {
					kind: "text",
					text: "Actual answer",
					truncated: false,
					omitted_chars: 0,
					max_chars: 13,
				},
			},
		];
		turn.hosted_searches = [
			search(),
			{
				...search(),
				latest_event_seq: 20,
				response_first_item_ordinal: 4,
				model_status: "finished",
				model_outcome: "success",
				activity: {
					...search().activity,
					status: "completed",
					action: {
						query: "known query",
						sources: [
							{ url: "https://example.com/source", title: "Actual source" },
						],
					},
				},
			},
		];
		const rows = buildConversationTranscript(data);
		const searches = rows.filter((row) => row.kind === "hosted_search");
		expect(searches).toHaveLength(1);
		expect(searches[0]?.search.activity.action?.sources).toHaveLength(1);
		expect(rows.findIndex((row) => row.kind === "hosted_search")).toBeLessThan(
			rows.findIndex((row) => row.id === "answer"),
		);
	});

	it.each([false, true])("keeps a failed partial search before a successful retry (retry search: %s) and leaves the current search at the tail", (retrySearch) => {
		const data = page();
		const turn = data.recent_turns[0];
		if (!turn) throw new Error("Missing fixture Turn");
		turn.items = [{
			item_id: "retry_answer",
			conversation_id: data.conversation_id,
			item_kind: "assistant_output",
			item_ordinal: 4,
			artifact_refs: [],
			created_at: data.conversation.created_at,
			body: { kind: "text", text: "Retry answer", truncated: false, omitted_chars: 0, max_chars: 12 },
		}];
		turn.active_model_call_id = "model_current";
		turn.hosted_searches = [
			{ ...search(), model_call_id: "model_current", model_call_ordinal: 3, first_event_seq: 50 },
			...(retrySearch ? [{
				...search(), model_call_id: "model_retry", model_call_ordinal: 2,
				first_event_seq: 30, response_first_item_ordinal: 4,
				model_status: "finished" as const, model_outcome: "success",
			}] : []),
			{
				...search(), model_status: "finished", model_outcome: "failure",
				next_response_first_item_ordinal: 4,
			},
		];
		const order = buildConversationTranscript(data).flatMap((row) =>
			row.kind === "hosted_search" ? [row.search.model_call_id] : row.id === "retry_answer" ? [row.id] : []);
		expect(order).toEqual([
			"model_search", ...(retrySearch ? ["model_retry"] : []), "retry_answer", "model_current",
		]);
	});

	it("scopes history to the requested Turn and does not merge equal provider IDs from separate model calls", () => {
		const data = page();
		const first = data.recent_turns[0];
		if (!first) throw new Error("Missing fixture Turn");
		first.node_run_id = "node_exact";
		first.hosted_searches = [
			search(),
			{
				...search(),
				model_call_id: "model_other",
				model_call_ordinal: 2,
				first_event_seq: 30,
			},
		];
		data.recent_turns.push({
			...first,
			turn_id: "turn_later",
			node_run_id: "node_later",
			turn_ordinal: 2,
			hosted_searches: [{ ...search(), turn_id: "turn_later" }],
		});
		const rows = buildConversationTranscript(data, {
			turnId: "turn_search",
		});
		expect(rows.filter((row) => row.kind === "hosted_search")).toHaveLength(2);
		expect(
			new Set(
				rows.filter((row) => row.kind === "hosted_search").map((row) => row.id),
			).size,
		).toBe(2);
		expect(rows.every((row) => row.turn.turn_id === "turn_search")).toBe(true);
	});

	it("shows actual queries/actions and opens only credential-free HTTP(S) sources in a new tab", () => {
		const row = search();
		row.activity.action = {
			type: "find_in_page",
			queries: ["first query", "second query"],
			pattern: "actual pattern",
			url: "https://example.com/page",
			sources: [
				{ url: "https://example.com/source", title: "Actual source" },
				{ url: "javascript:alert(1)", title: "Unsafe source" },
				{
					url: "https://user:password@example.com/",
					title: "Credential source",
				},
			],
		};
		const html = render(row);
		expect(html).toContain("tool-row transcript-tool-row hosted-search-row");
		expect(html).toContain("first query · 2 queries");
		expect(html).not.toContain("message-bubble");
		expect(html).toContain("first query");
		expect(html).toContain("second query");
		expect(html).toContain("actual pattern");
		expect(html).toContain(
			'href="https://example.com/source" target="_blank" rel="noopener noreferrer"',
		);
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain("password");
	});

	it.each([undefined, []])(
		"does not infer an empty search result from sources=%s",
		(sources) => {
			const row = search();
			row.activity = {
				provider_tool_call_id: "provider_search",
				tool_id: "tool:web.search",
				...(sources ? { action: { sources } } : {}),
			};
			const html = render(row);
			expect(html).toContain("Query not provided.");
			expect(html).toContain(
				sources ? "No source links provided." : "Sources not provided.",
			);
			expect(html).not.toContain("No results");
			expect(html).not.toContain("0 results");
		},
	);

	it.each(["failed", "error"])("shows reported search %s with the shared failed-tool style", status => {
		const row = search();
		row.activity.status = status;
		const html = render(row);
		expect(html).toContain('class="tool-result fail"');
		expect(html).toContain("Failed");
		expect(html).toContain("known query");
	});

	it("keeps partial facts when the parent fails and qualifies uncertain live status", () => {
		const row = search();
		row.model_status = "finished";
		row.model_outcome = "failure";
		expect(render(row)).toContain("Search activity recorded");
		expect(render(row)).toContain("known query");
		const html = renderToStaticMarkup(
			createElement(ConversationHostedSearchRow, {
				search: search(),
				turnStatus: "running",
				readStateUncertain: true,
			}),
		);
		expect(html).toContain("Status unconfirmed");
		expect(html).not.toContain("Searching…");
	});
});

function search(): ConversationHostedSearchDTO {
	return {
		turn_id: "turn_search",
		model_call_id: "model_search",
		model_call_ordinal: 1,
		first_event_seq: 10,
		latest_event_seq: 10,
		model_status: "running",
		activity: {
			provider_tool_call_id: "provider_search",
			tool_id: "tool:web.search",
			status: "in_progress",
			action: { query: "known query" },
		},
	};
}
function page() {
	return buildFreshConversationPageFixture({
		sessionId: "session_search",
		conversationId: "conversation_search",
		title: "Search conversation",
		status: "open",
		now: "2026-09-23T00:00:00Z",
		messages: [],
		owner: {
			kind: "actor",
			actor_id: "actor_search",
			actor_kind: "captain",
			lifecycle: "active",
		},
		currentTurn: {
			turnId: "turn_search",
			status: "running",
			text: "Find sources",
		},
	});
}
function render(search: ConversationHostedSearchDTO) {
	return renderToStaticMarkup(
		createElement(ConversationHostedSearchRow, {
			search,
			turnStatus: "running",
		}),
	);
}
