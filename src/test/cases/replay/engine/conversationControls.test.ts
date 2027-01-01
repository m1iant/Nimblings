import { resolveQueuedGuide } from "../../../tooling/replay/engine/batch3ActionResolution";
import { createActionDeadline } from "../../../tooling/replay/engine/waitObserver";
import { testTime } from "../../../support/common/testTime";
import { describe, expect, it, vi } from "vitest";
import { executeConversationAction } from "../../../tooling/replay/engine/conversationActions";
import type { WebUIAction } from "../../../tooling/replay/webuiActionSchema";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";

function action(kind: string, channelId: string, payload = {}): WebUIAction {
	return { action_id: "control", kind, target: { ref: { type: "turn", scope: "for_channel", channel_id: channelId, turn_ordinal: 2 } }, payload, wait_for: { kind: "none" }, timeout_ms: 30000 } as WebUIAction;
}
const owner = (channel: string) => ({ conversation_id: "conversation", actor_id: channel === "captain" ? "actor_captain" : "editor-actor", ...(channel === "captain" ? {} : { teammate_id: "editor" }) });
const activeTurn = { turn_id: "turn", conversation_id: "conversation", status: "waiting_tool" };
function queuePage(channel: string) { return { status: "ok", kind: "queue", session_id: "session", queue_scope: "conversation:conversation", snapshot_event_seq: 17,
	guide_target: { available: true, kind: channel === "captain" ? "captain" : "agent", conversation_id: "conversation", expected_turn_id: "turn" },
	items: [{ kind: "input", command_id: "queued", conversation_id: "conversation", input_item_id: "item", capabilities: { actions: { guide: { available: true } } } }],
	page: { limit: 30, has_more: false },
}; }
describe("graph-free Conversation controls", () => {
	it.each(["captain", "editor"])("guides the exact active %s Turn via a real enqueue receipt and public queue", async channel => {
		const request = vi.fn(async (ignoredRequest: AppServerRequest) => (channel === "editor" ? { status: "queued", item_id: "item" } : { status: "accepted", command_id: "queued" }));
		const read = vi.fn(async () => queuePage(channel));
		await executeConversationAction({ action: action("conversation.message.submit", channel, { mode: "guide", text: "  first five\n" }), session_id: "session", request, read,
			resolve_channel: () => owner(channel), resolve_turn: () => activeTurn });
		expect(request).toHaveBeenCalledTimes(2);
		expect(request.mock.calls[0]![0]).toEqual({ method: "POST", path: channel === "captain" ? "/sessions/session/captain-turns" : "/sessions/session/conversations/conversation/agent-messages", body: {
			client_command_id: "normalized-guide-enqueue:control", payload: channel === "captain" ? { conversation_id: "conversation", requested_by: { actor_id: "actor_captain", conversation_id: "conversation" }, input_content: { parts: [{ type: "text", text: "  first five\n" }] } } : { command_result: true, requested_by: { actor_id: "editor-actor", conversation_id: "conversation" }, input_content: { parts: [{ type: "text", text: "  first five\n" }] } },
		} });
		expect(read).toHaveBeenCalledWith(expect.objectContaining({ method: "GET", path: "/sessions/session/queue?queue_scope=conversation%3Aconversation&limit=30" }));
		expect(request.mock.calls[1]![0]).toEqual({ method: "POST", path: "/sessions/session/queue/guide", body: { client_command_id: "normalized_control", payload: {
			queue_scope: "conversation:conversation", target_command_id: "queued", expected_input_item_id: "item", expected_snapshot_event_seq: 17, expected_turn_id: "turn",
			requested_by: { actor_id: owner(channel).actor_id, conversation_id: "conversation" },
		} } });
	});

	it.each(["missing read", "missing Conversation", "missing Actor", "wrong Turn owner", "finished Turn"])("rejects Guide before any enqueue/bootstrap: %s", async fault => {
		const request = vi.fn(), read = vi.fn();
		await expect(executeConversationAction({ action: action("conversation.message.submit", "editor", { mode: "guide", text: "guide" }), session_id: "session", request,
			...(fault === "missing read" ? {} : { read }), resolve_channel: () => ({ ...owner("editor"), ...(fault === "missing Conversation" ? { conversation_id: undefined } : {}), ...(fault === "missing Actor" ? { actor_id: undefined } : {}) }),
			resolve_turn: () => ({ ...activeTurn, ...(fault === "wrong Turn owner" ? { conversation_id: "other" } : {}), ...(fault === "finished Turn" ? { status: "completed" } : {}) }),
		})).rejects.toThrow();
		expect(request).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
	});

	it.each(["bad receipt", "cancelled", "wrong item", "wrong scope", "wrong session", "wrong target", "ainode", "disabled", "duplicate", "other owner"])("does not steer or retry after a failed second stage resolution: %s", async fault => {
		const page = queuePage("editor");
		if (fault === "wrong scope") page.queue_scope = "conversation:other";
		if (fault === "wrong session") page.session_id = "other";
		if (fault === "wrong target") page.guide_target.expected_turn_id = "later";
		if (fault === "ainode") page.guide_target.kind = "ainode";
		if (fault === "disabled") page.items[0]!.capabilities.actions.guide.available = false;
		if (fault === "duplicate") page.items.push(structuredClone(page.items[0]!));
		if (fault === "other owner") page.items[0]!.conversation_id = "other";
		const request = vi.fn(async () => fault === "bad receipt" ? { status: "accepted" } : { status: fault === "cancelled" ? "cancelled" : "accepted", command_id: "queued", item_id: fault === "wrong item" ? "wrong" : "item" });
		await expect(executeConversationAction({ action: action("conversation.message.submit", "editor", { mode: "guide", text: "guide" }), session_id: "session", request, read: async () => page,
			resolve_channel: () => owner("editor"), resolve_turn: () => activeTurn })).rejects.toThrow();
		expect(request).toHaveBeenCalledTimes(1);
	});

	it.each(["captain", "editor"])("interrupts the exact %s Turn with its Conversation's requester", async channel => {
		const request = vi.fn(async (ignoredRequest: AppServerRequest) => ({ status: "completed" }));
		await executeConversationAction({ session_id: "session", request, resolve_channel: () => owner(channel), resolve_turn: () => ({ turn_id: "interrupted-turn", conversation_id: "conversation", status: "waiting_tool" }), action: action("conversation.interrupt", channel) });
		expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "/sessions/session/conversations/conversation/pause", body: expect.objectContaining({ payload: { expected_turn_id: "interrupted-turn", requested_by: { actor_id: owner(channel).actor_id, conversation_id: "conversation" } } }) }));
	});

	it("submits the next ordinary Teammate message to the same channel without a Resume command", async () => {
		const next = { ...action("conversation.message.submit", "editor", { mode: "queue", text: "Finish the check." }), target: { ref: { type: "conversation", scope: "for_channel", channel_id: "editor" } } } as WebUIAction;
		const request = vi.fn(async (ignoredRequest: AppServerRequest) => ({ status: "accepted" }));
		await executeConversationAction({ action: next, session_id: "session", request, resolve_channel: () => owner("editor"), resolve_turn: () => { throw new Error("A fresh message does not address the interrupted Turn."); } });
		expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "/sessions/session/conversations/conversation/agent-messages", body: expect.objectContaining({ payload: { command_result: true, requested_by: { actor_id: "editor-actor", conversation_id: "conversation" }, input_content: { parts: [{ type: "text", text: "Finish the check." }] } } }) }));
	});
});

describe("Guide queue observation", () => {
	const resolved = (read: (request: AppServerRequest) => Promise<unknown>, timeoutMs = testTime(1000)) => resolveQueuedGuide({
		session_id: "session", conversation_id: "conversation", turn_id: "turn", isCaptain: false,
		receipt: { status: "accepted", command_id: "queued", item_id: "item" }, read,
		deadline: createActionDeadline({ action_id: "guide", timeout_ms: timeoutMs }),
	});
	it("resolves an exact later page and ignores same-text other Commands", async () => {
		const first = queuePage("editor"), second = queuePage("editor");
		first.items[0]!.command_id = "same-text-interference"; first.items[0]!.input_item_id = "interference_item";
		const read = vi.fn(async (request: AppServerRequest) => request.path.includes("cursor=") ? second : { ...first, page: { limit: 30, has_more: true, next_cursor: "page/2" } });
		await expect(resolved(read)).resolves.toMatchObject({ target_command_id: "queued", expected_input_item_id: "item", expected_snapshot_event_seq: 17 });
		expect(read.mock.calls[1]![0].path).toContain("cursor=page%2F2");
	});
	it.each(["snapshot", "target", "cycle", "missing cursor"])("rejects pagination %s changes", async fault => {
		const first = queuePage("editor"), second = queuePage("editor"); first.items = [];
		if (fault === "snapshot") second.snapshot_event_seq++;
		if (fault === "target") second.guide_target.expected_turn_id = "new_turn";
		const read = vi.fn(async () => read.mock.calls.length === 1 ? { ...first, page: { limit: 30, has_more: true, ...(fault === "missing cursor" ? {} : { next_cursor: "next" }) } } : { ...second, page: { limit: 30, has_more: fault === "cycle", next_cursor: "next" } });
		await expect(resolved(read)).rejects.toThrow();
	});
	it("uses the original deadline when the admitted queue row never appears", async () => {
		const page = queuePage("editor"); page.items = [];
		await expect(resolved(async () => page, testTime(25))).rejects.toThrow(/deadline/);
	});
	it("does not renew the budget for a public read that never resolves", async () => {
		await expect(resolved(async () => new Promise(() => {}), testTime(25))).rejects.toThrow(/deadline/);
	});
	it("keeps enqueue identities disjoint from action identities and preserves original punctuation", async () => {
		const ids: string[] = [];
		for (const actionId of ["x/y", "x?y", "normalized-guide-enqueue:x/y"]) {
			const request = vi.fn(async (request: AppServerRequest) => { ids.push((request.body as { client_command_id: string }).client_command_id); return { status: "accepted", command_id: "queued" }; });
			await executeConversationAction({ session_id: "session", action: { ...action("conversation.message.submit", "captain", { mode: "guide", text: "guide" }), action_id: actionId }, request, read: async () => queuePage("captain"), resolve_channel: () => owner("captain"), resolve_turn: () => activeTurn });
		}
		const enqueues = ids.filter(id => id.startsWith("normalized-guide-enqueue:"));
		expect(new Set(enqueues).size).toBe(3); expect(enqueues.every(id => !id.startsWith("normalized_"))).toBe(true);
	});
});
