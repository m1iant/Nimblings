import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConversationReadScope, readClient } from "../../../../../webUI/data/readClient";

afterEach(() => vi.unstubAllGlobals());

describe("Conversation page read client", () => {
	it.each([
		undefined,
		{ kind: "root" },
		{ kind: "turn", turnId: "turn/exact" },
		{ kind: "node_run", nodeRunId: "node/exact", graphNodeId: "block/exact" },
	] satisfies Array<ConversationReadScope | undefined>)("preserves exact scope when requesting older actual Turns: %j", async scope => {
		const fetch = vi.fn(async (ignoredUrl: string) => new Response(JSON.stringify({ status: "ok" })));
		vi.stubGlobal("fetch", fetch);
		await readClient.conversation("session/a", "conversation/b", scope, {
			actualTurns: true, turnLimit: 4, beforeTurnOrdinal: 17,
		});
		const url = new URL(String(fetch.mock.calls[0]?.[0]), "http://localhost");
		expect(url.pathname).toBe("/sessions/session%2Fa/conversations/conversation%2Fb");
		expect(url.searchParams.get("paging")).toBe("actual");
		expect(url.searchParams.get("turn_limit")).toBe("4");
		expect(url.searchParams.get("before_turn_ordinal")).toBe("17");
		if (scope?.kind === "root") expect(url.searchParams.get("scope")).toBe("root");
		if (scope?.kind === "turn") expect(url.searchParams.get("turn_id")).toBe(scope.turnId);
		if (scope?.kind === "node_run") {
			expect(url.searchParams.get("node_run_id")).toBe(scope.nodeRunId);
			expect(url.searchParams.get("graph_node_id")).toBe(scope.graphNodeId);
		}
	});

	it("leaves the generic reader's paging contract unchanged", async () => {
		const fetch = vi.fn(async (ignoredUrl: string) => new Response(JSON.stringify({ status: "ok" })));
		vi.stubGlobal("fetch", fetch);
		await readClient.conversation("session", "conversation");
		expect(fetch.mock.calls[0]?.[0]).toBe("/sessions/session/conversations/conversation");
	});
});
