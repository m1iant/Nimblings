import { describe, expect, it } from "vitest";
import { getConversationPageRoute, readConversationPage } from "../../../../../server/conversations/conversationPages";
import { handleAppServerHttpReadRequest } from "../../../../../server/http/readRouter";
import { admitConversationTurn, completeAssistantTurn, freshConversationContext } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { testTime } from "../../../../support/common/testTime";

describe("Exact Agent Conversation Turn read", () => {
	it("reads an old Turn beyond the latest page without mixing later tasks, including after reopen", async () => {
		const { db, context } = await freshConversationContext();
		for (let index = 0; index < 42; index++) {
			const at = new Date(Date.UTC(2026, 8, 23, 0, 0, index)).toISOString();
			admitConversationTurn(db, { commandId: `command_${index}`, itemId: `input_${index}`, turnId: `turn_${index}`, text: `Task ${index}`, at });
			completeAssistantTurn(db, { turnId: `turn_${index}`, modelCallId: `model_${index}`, itemId: `answer_${index}`, text: `Answer ${index}`, startedAt: at, completedAt: at });
		}
		const latest = await readConversationPage(context, "conversation_captain");
		if (latest?.status !== "ok") throw new Error("Missing latest page");
		expect(latest.recent_turns.map((turn) => turn.turn_id)).not.toContain("turn_0");
		const options = { transcriptScope: { kind: "turn" as const, turnId: "turn_0" } };
		const exact = await readConversationPage(context, "conversation_captain", options);
		expect(exact).toMatchObject({ status: "ok", recent_turns: [{ turn_id: "turn_0", input_item: { body: { text: "Task 0" } }, items: [{ body: { text: "Answer 0" } }] }], queued_inputs: [], has_older_turns: false });
		if (exact?.status !== "ok") throw new Error("Missing exact page");
		expect(exact.recent_turns).toHaveLength(1);
		const response = await handleAppServerHttpReadRequest(context, { method: "GET", path: `/sessions/${context.sessionId}/conversations/conversation_captain?turn_id=turn_0` });
		expect(response.statusCode).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({ recent_turns: [{ turn_id: "turn_0" }] });
		const reopened = await reopenTempSessionDb(db);
		expect(await readConversationPage({ ...context, db: reopened }, "conversation_captain", options)).toEqual(exact);
	}, testTime(15_000));

	it("fails closed for missing or foreign Turn identity instead of opening latest", async () => {
		const { db, context } = await freshConversationContext();
		admitConversationTurn(db, { commandId: "command", itemId: "input", turnId: "turn", text: "Task", at: "2026-09-23T00:00:00Z" });
		for (const turnId of ["missing", ""]) {
			expect(await getConversationPageRoute(context, { sessionId: context.sessionId, conversationId: "conversation_captain", options: { transcriptScope: { kind: "turn", turnId } } })).toMatchObject({ http_status: 404 });
			const response = await handleAppServerHttpReadRequest(context, { method: "GET", path: `/sessions/${context.sessionId}/conversations/conversation_captain?turn_id=${turnId}` });
			expect(response.statusCode).toBe(404);
		}
		expect(await getConversationPageRoute(context, { sessionId: context.sessionId, conversationId: "different_conversation", options: { transcriptScope: { kind: "turn", turnId: "turn" } } })).toMatchObject({ http_status: 404 });
	});
});
