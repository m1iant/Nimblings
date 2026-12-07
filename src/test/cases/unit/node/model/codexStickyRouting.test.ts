import { describe, expect, it } from "vitest";

import {
	CODEX_SESSION_ID_HEADER,
	CODEX_THREAD_ID_HEADER,
	CODEX_TURN_STATE_HEADER,
	CodexStickyRouting,
	codexConversationUuid,
} from "../../../../../model/providers/codex/stickyRouting";

const conversation = "conversation_0123456789abcdef0123456789abcdef";
const uuid = "01234567-89ab-cdef-0123-456789abcdef";
const headersWith = (value?: string) => ({ get: (name: string) => (value !== undefined && name === CODEX_TURN_STATE_HEADER ? value : null) });

describe("Codex sticky routing", () => {
	it("derives one UUID per conversation", () => {
		expect(codexConversationUuid(conversation)).toBe(uuid);
		const hashed = codexConversationUuid("conversation_captain");
		expect(hashed).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(codexConversationUuid("conversation_captain")).toBe(hashed);
		expect(codexConversationUuid("session_other")).not.toBe(hashed);
	});

	it("sends no routing headers for a request without a conversation", () => {
		expect(new CodexStickyRouting().requestHeaders(undefined)).toEqual({});
		expect(new CodexStickyRouting().requestHeaders({ turn_id: "turn_1" })).toEqual({});
	});

	it("names the conversation before any turn state exists and falls back to the session id", () => {
		const routing = new CodexStickyRouting();
		expect(routing.requestHeaders({ conversation_id: conversation, turn_id: "turn_1" })).toEqual({
			[CODEX_SESSION_ID_HEADER]: uuid,
			[CODEX_THREAD_ID_HEADER]: uuid,
		});
		expect(routing.requestHeaders({ session_id: "session_0123456789abcdef0123456789abcdef" })).toEqual({
			[CODEX_SESSION_ID_HEADER]: uuid,
			[CODEX_THREAD_ID_HEADER]: uuid,
		});
	});

	it("replays the first turn-state token of a Turn and never shares it with another Turn", () => {
		const routing = new CodexStickyRouting();
		const turnA = { conversation_id: conversation, turn_id: "turn_a" };
		const turnB = { conversation_id: conversation, turn_id: "turn_b" };
		routing.observeResponse(turnA, headersWith("state-a1"));
		routing.observeResponse(turnA, headersWith("state-a2"));
		routing.observeResponse(turnB, headersWith(undefined));
		expect(routing.requestHeaders(turnA)[CODEX_TURN_STATE_HEADER]).toBe("state-a1");
		expect(routing.requestHeaders(turnB)).not.toHaveProperty(CODEX_TURN_STATE_HEADER);
		expect(routing.requestHeaders({ conversation_id: "conversation_other", turn_id: "turn_a" })).not.toHaveProperty(CODEX_TURN_STATE_HEADER);
	});

	it("ignores blank tokens and responses without a Turn", () => {
		const routing = new CodexStickyRouting();
		routing.observeResponse({ conversation_id: conversation, turn_id: "turn_a" }, headersWith("   "));
		routing.observeResponse({ conversation_id: conversation }, headersWith("state-x"));
		expect(routing.turnStateFor({ conversation_id: conversation, turn_id: "turn_a" })).toBeUndefined();
	});

	it("forgets the oldest Turns beyond its bound", () => {
		const routing = new CodexStickyRouting(2);
		for (const turn of ["turn_1", "turn_2", "turn_3"]) {
			routing.observeResponse({ conversation_id: conversation, turn_id: turn }, headersWith(`state-${turn}`));
		}
		expect(routing.turnStateFor({ conversation_id: conversation, turn_id: "turn_1" })).toBeUndefined();
		expect(routing.turnStateFor({ conversation_id: conversation, turn_id: "turn_2" })).toBe("state-turn_2");
		expect(routing.turnStateFor({ conversation_id: conversation, turn_id: "turn_3" })).toBe("state-turn_3");
	});
});
