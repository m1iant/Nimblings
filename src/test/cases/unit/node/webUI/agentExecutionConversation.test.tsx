import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serverPushSchema, idSchema } from "../../../../../core";
import { readClient } from "../../../../../webUI/data/readClient";
import { liveReadInvalidations } from "../../../../../webUI/data/liveInvalidation";
import { liveModelTextStore, modelTextStreamId } from "../../../../../webUI/data/liveModelText";
import { ConversationInputCell } from "../../../../../webUI/conversations/input/conversationInputStore";
import * as sendPresentation from "../../../../../webUI/conversations/input/conversationSendPresentation";
import { createOptimisticConversationInput, type OptimisticConversationInput } from "../../../../../webUI/conversations/pageConversationTranscript";
import { ConversationPanel } from "../../../../../webUI/conversations/pageConversation";
import { qk } from "../../../../../webUI/data/queryKeys";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";

const sessionId = idSchema.parse("session_agent_execution");
const conversationId = "teammate_reused_conversation";
const turnId = "exact_spawned_turn";
const key = qk.conversation(sessionId, conversationId, `window:turn:${turnId}`);

afterEach(() => {
	liveModelTextStore.clearSession(sessionId);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("Agent execution Conversation panel", () => {
	it.each(["running", "paused", "waiting_input", "waiting_agent", "waiting_tool", "completed"] as const)("keeps exact %s Agent execution model controls correctly scoped", (status) => {
		const client = new QueryClient();
		const data = page("running");
		data.recent_turns[0].status = status;
		data.conversation.model_selection = {
			status: "available", source: "current_configuration", scope: "agent", provider_id: "openai", model_id: "gpt-6-astra", reasoning_effort: "xhigh", effort_source: "role_configuration",
			control: { session_id: sessionId, conversation_id: conversationId, revision: 0, model_id: null, reasoning_effort: null, inherited: { provider_id: "openai", model_id: "gpt-6-astra", reasoning_effort: "xhigh", effort_source: "role_configuration" }, editable: true },
		};
		client.setQueryData(key, data);
		try {
			const html = renderPanel(client);
			expect(html.includes('aria-label="Change provider, model and reasoning effort for this conversation"')).toBe(status !== "completed");
		} finally { client.clear(); }
	});
	it("reads an explicit Turn and excludes later cached tasks and optimistic input", async () => {
		const data = page("completed");
		const fetcher = vi.fn(async (ignoredInput: RequestInfo | URL) => new Response(JSON.stringify(data), { status: 200 }));
		vi.stubGlobal("fetch", fetcher);
		expect(await readClient.conversation(sessionId, conversationId, { kind: "turn", turnId })).toEqual(data);
		expect(fetcher.mock.calls[0]?.[0]).toBe(`/sessions/${sessionId}/conversations/${conversationId}?turn_id=${turnId}`);
		const client = new QueryClient();
		client.setQueryData(key, data);
		client.setQueryData(qk.conversation(sessionId, conversationId), page("completed", "Later unrelated task"));
		const laterInputs = [createOptimisticConversationInput("Later optimistic input", "later_command")];
		vi.spyOn(sendPresentation, "useImmediateConversationInputs").mockReturnValue({
			value: laterInputs, revision: 0, cell: new ConversationInputCell<readonly OptimisticConversationInput[]>(laterInputs), set: vi.fn(),
			visible: laterInputs, add: vi.fn(),
		});
		try {
			const html = renderPanel(client);
			expect(html).toContain("Exact delegated task");
			expect(html).not.toContain("Later unrelated task");
			expect(html).not.toContain("Later optimistic input");
			expect(html).not.toContain("Send message");
		} finally { client.clear(); }
	});

	it("streams only its active ModelCall and refreshes the same scoped key to terminal on a push, without a timer", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		let data = page("running");
		const read = vi.spyOn(readClient, "conversation").mockImplementation(async () => data);
		const observer = new QueryObserver(client, {
			queryKey: key,
			queryFn: () => readClient.conversation(sessionId, conversationId, { kind: "turn", turnId }),
		});
		const unsubscribe = observer.subscribe(() => undefined);
		try {
			await observer.refetch();
			const query = client.getQueryCache().find({ queryKey: key, exact: true });
			for (const [id, text] of [["model_exact", "Exact streaming answer"], ["model_later", "Later streaming answer"]]) {
				liveModelTextStore.append({ kind: "content_delta", session_id: sessionId,
					server_message_id: `push_${id}`, sent_at: "2026-09-23T00:00:00Z",
					stream_id: modelTextStreamId(id), content_kind: "model_text", sequence: 0, text_delta: text });
			}
			expect(renderPanel(client)).toContain("Exact streaming answer");
			expect(renderPanel(client)).not.toContain("Later streaming answer");
			data = page("completed");
			const push = serverPushSchema.parse({ kind: "target_updated", session_id: sessionId,
				server_message_id: "turn_finished", sent_at: "2026-09-23T00:00:01Z", latest_event_seq: 1, affected_targets: [],
				read_model_hints: [{ kind: "conversation_turn", session_id: sessionId, conversation_id: conversationId, turn_id: turnId }] });
			if (push.kind !== "target_updated") throw new Error("Expected target update fixture");
			const before = read.mock.calls.length;
			await Promise.all(liveReadInvalidations(push, sessionId).map((entry) => client.invalidateQueries(entry)));
			expect(read.mock.calls.length).toBe(before + 1);
			expect(read).toHaveBeenLastCalledWith(sessionId, conversationId, { kind: "turn", turnId }, { actualTurns: true, turnLimit: 1, itemLimit: 40 });
			expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(query);
			expect(observer.getCurrentResult().data).toEqual(data);
			expect(renderPanel(client)).not.toContain("Exact streaming answer");
			expect(renderPanel(client)).toContain("Exact delegated task");
		} finally { unsubscribe(); client.clear(); }
	});
});

function page(status: "running" | "completed", text = "Exact delegated task") {
	const data = buildFreshConversationPageFixture({ sessionId, conversationId, title: "Agent task", status: "open",
		owner: { kind: "actor", actor_id: "teammate_actor", actor_kind: "teammate", lifecycle: "active" },
		now: "2026-09-23T00:00:00Z", messages: [], currentTurn: { turnId, status, text } });
	const turn = data.recent_turns[0];
	if (!turn) throw new Error("Missing fixture Turn");
	if (status === "running") turn.active_model_call_id = "model_exact";
	return data;
}

function renderPanel(client: QueryClient, metadataInParent = false) {
	return renderToStaticMarkup(createElement(QueryClientProvider, { client },
		createElement(ConversationPanel, { sessionId, conversationId, turnId, openTab: () => undefined, showComposer: false, metadataInParent,
		})));
}

it("keeps the real transcript and source while its detail owns task status and the full conversation owns delivery time", () => {
 const client=new QueryClient();const data=page("completed");const turn=data.recent_turns[0];
 turn.terminal_at="2026-09-23T00:00:05Z";
 turn.delegation={parent_turn_id:"caller_turn",parent_conversation_id:"captain",parent_actor_kind:"captain",parent_label:"Captain",spawn_operation_id:"spawn_exact",result_returned_at:"2026-09-23T00:00:06Z"};
 client.setQueryData(key,data);
 try {
  const normal=renderPanel(client);expect(normal.replace(/<[^>]*>/g," ")).toMatch(/completed/i);expect(normal).toContain("Task from");expect(normal).toContain("Result returned");expect(normal).toContain("2026-09-23T00:00:06Z");
  const embedded=renderPanel(client,true);expect(embedded).toContain("Exact delegated task");expect(embedded).not.toContain("Result returned");
  expect(embedded.replace(/<[^>]*>/g," ")).not.toMatch(/completed/i);expect(embedded).toContain("Task from");expect(embedded).not.toContain('class="conversation-turn-ended"');
  turn.final_result_preview={text:"Actual published result",truncated:false,omitted_chars:0,max_chars:100};
  client.setQueryData(key,structuredClone(data));expect(renderPanel(client,true)).toContain("Actual published result");
  turn.status="interrupted";client.setQueryData(key,structuredClone(data));
  const interrupted=renderPanel(client,true);expect(interrupted).toContain("This request was interrupted before completion.");expect(interrupted).toContain("Review any work already recorded before continuing.");expect(interrupted).not.toContain("<strong>Turn");
 } finally {client.clear();}
});
