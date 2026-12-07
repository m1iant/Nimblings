import { describe, expect, it } from "vitest";

import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { TOOL_HOST_CLOSING_TEXT, UNSETTLED_TOOL_CALL_STOPPED_TEXT } from "../../../../../prompts";
import { readExactRetryChildTurnIdSync } from "../../../../../storage";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";

// A normal host close stops Captain's in-flight web.fetch while it waits for DNS. The stored error keeps its structured host-close
// marker and shutdown wording, without becoming a retryable timeout. After reopen the Turn waits for the user to Resume; only then
// does Captain continue once, carrying the full stored shutdown explanation in the fetch result.

describe("normal host close while Captain's web.fetch is in flight", { timeout: testTime(120_000) }, () => {
	it("waits for Resume after reopen, then continues once with the full web.fetch shutdown explanation", async () => {
		await withRestartHost("web_fetch_on_close", async (restart) => {
			restart.startChild();
			await restart.waitForEvent("fetch_in_flight");
			restart.signalChild("SIGTERM");
			expect(await restart.waitForChildExit(), restart.childLog()).toEqual({ code: 0, signal: null });

			const host = await restart.startNextHost(() => ({ text: "noted the cancelled fetch" }));
			const db = host.db!;
			const stored = db.sqlite.prepare(`SELECT tool.error_json, item.json_body, operation.outcome FROM tool_invocations tool
				JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
				LEFT JOIN conversation_items item ON item.item_id = tool.result_item_id
				WHERE tool.tool_id = 'tool:web.fetch'`).get() as { error_json: string | null; json_body: string | null; outcome: string | null };
			const text = JSON.stringify(stored);
			expect(text).not.toMatch(/timeout|timed out|exceeded its bounded execution time/i);
			const error = JSON.parse(stored.error_json!);
			expect(error).toMatchObject({ retryable: false, detail_json: { kind: "host_closing_tool_stopped", stage: "started" } });
			expect(`${error.code} ${error.message}`).not.toContain("host_closing");
			expect(text).not.toMatch(/"retryable":true/);
			const page = await restart.conversation();
			expect(page.recent_turns).toHaveLength(1);
			const turnId = page.recent_turns[0]!.turn_id;
			const pending = page.pending_resume!;
			expect(pending).toMatchObject({ source_turn_id: turnId });
			expect(restart.model!.requests).toHaveLength(0);
			if (page.conversation.owner.kind !== "actor") throw new Error("Missing Captain page owner");
			const resumed = await handleAppServerHttpMutationRequest(host.context!, {
				method: "POST", path: `/sessions/${host.sessionId}/captain-turns/${turnId}/resume`,
				body: JSON.stringify({ client_command_id: "resume_web_fetch", payload: {
					conversation_id: page.conversation.conversation_id,
					expected_retryable_event_seq: pending.retryable_event_seq,
					requested_by: { actor_id: page.conversation.owner.actor_id, conversation_id: page.conversation.conversation_id },
				} }),
			});
			expect(resumed.statusCode).toBe(200);
			const resumedBody = JSON.parse(resumed.body);
			expect(resumedBody).toMatchObject({ status: "completed" });
			const retryTurnId = readExactRetryChildTurnIdSync(db, resumedBody.command_id, turnId);
			expect(retryTurnId).toBeTypeOf("string");
			await waitUntil(async () => (await restart.turns()).some((turn) => turn.turn_id === retryTurnId && turn.status === "completed"), "Captain's retry Turn completed after Resume", { timeoutMs: 30_000 });
			expect(restart.model!.requests).toHaveLength(1);
			const request = restart.model!.requests[0]!;
			expect(request.turnId).toBe(retryTurnId);
			const results = request.request.input.filter((item) => item.tool_result?.toolCallId === "fetch");
			expect(results).toHaveLength(1);
			expect(results[0]!.tool_result!.modelText).toContain(TOOL_HOST_CLOSING_TEXT);
			expect(results[0]!.tool_result!.modelText).not.toContain(UNSETTLED_TOOL_CALL_STOPPED_TEXT);
			expect(results[0]!.tool_result!.modelText).not.toMatch(/web_timeout|host_closing/);
			expect(requestText(request)).not.toMatch(/web_timeout|host_closing/);
			restart.assertSound();
		});
	});
});
