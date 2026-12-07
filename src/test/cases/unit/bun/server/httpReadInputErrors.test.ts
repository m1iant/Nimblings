import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { handleAppServerHttpReadRequest } from "../../../../../server/http/readRouter";
import {
	completeToolInvocation,
	readLatestEventSeq,
	startToolInvocation,
	storeContextBaseline,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	admitConversationTurn,
	completeAssistantTurn,
	freshConversationContext,
} from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("HTTP read routes answer wrong-kind identities and out-of-range coordinates as input errors", () => {
	it("answers a Message detail for an existing conversation item that is not an accepted message with the not_found body", async () => {
		const { db } = await freshConversationContext();
		admitConversationTurn(db, { commandId: "command_hello", itemId: "item_hello", turnId: "turn_hello", text: "Hello", at: "2026-09-06T00:00:00.000Z" });
		completeAssistantTurn(db, {
			turnId: "turn_hello", modelCallId: "model_hello", itemId: "item_reply", text: "Hi there.",
			startedAt: "2026-09-06T00:00:01.000Z", completedAt: "2026-09-06T00:00:02.000Z",
		});
		const sessionId = db.session.session_id;

		const accepted = await get(db, `/sessions/${sessionId}/messages/item_hello`);
		expect(accepted.statusCode).toBe(200);
		expect(JSON.parse(accepted.body)).toMatchObject({ status: "ok", message_id: "item_hello" });

		const reply = await get(db, `/sessions/${sessionId}/messages/item_reply`);
		expect({ statusCode: reply.statusCode, body: JSON.parse(reply.body) }).toEqual({
			statusCode: 404,
			body: { status: "not_found", session_id: sessionId, message_id: "item_reply" },
		});
		const missing = await get(db, `/sessions/${sessionId}/messages/item_missing`);
		expect(JSON.parse(missing.body)).toEqual(JSON.parse(reply.body.replace("item_reply", "item_missing")));

		// The reply above is both "not user input" and "produced by a Turn". A system Item written
		// outside any Turn covers the kind check on its own. (User input produced by a Turn is
		// ruled out by the conversation_items CHECK constraint, so it has no product-made case.)
		const baseline = storeContextBaseline(db, { conversation_id: "conversation_captain", versions: {} });
		const system = await get(db, `/sessions/${sessionId}/messages/${baseline.item_id}`);
		expect({ statusCode: system.statusCode, body: JSON.parse(system.body) }).toEqual({
			statusCode: 404,
			body: { status: "not_found", session_id: sessionId, message_id: baseline.item_id },
		});
	});

	it("answers an Operation detail at a coordinate newer than the Session with the invalid_request body", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningTestTurnOwner(db, "http_input_errors");
		startToolInvocation(db, {
			tool_invocation_id: "operation_input_errors",
			tool_id: "tool:test.fixed_s",
			direct: { turn_id: owner.turn_id, input: { request: "fixed" } },
			created_at: "2026-09-06T00:00:00.000Z",
		});
		completeToolInvocation(db, {
			tool_invocation_id: "operation_input_errors",
			outcome: "success",
			result: { fixed: true },
			terminal_at: "2026-09-06T00:00:01.000Z",
		});
		const sessionId = db.session.session_id;
		const latest = await readLatestEventSeq(db);
		const malformed = await get(db, `/sessions/${sessionId}/operations/operation_input_errors?snapshot_event_seq=-1`);
		const expected = {
			status: "invalid_request",
			session_id: sessionId,
			operation_id: "operation_input_errors",
			error: { code: "operation_identity_invalid", message: "Operation id or Event boundary is malformed." },
		};
		expect({ statusCode: malformed.statusCode, body: JSON.parse(malformed.body) }).toEqual({ statusCode: 400, body: expected });
		for (const seq of [latest + 1, latest + 100]) {
			const response = await get(db, `/sessions/${sessionId}/operations/operation_input_errors?snapshot_event_seq=${seq}`);
			expect({ statusCode: response.statusCode, body: JSON.parse(response.body) }, String(seq)).toEqual({ statusCode: 400, body: expected });
		}
		const atLatest = await get(db, `/sessions/${sessionId}/operations/operation_input_errors?snapshot_event_seq=${latest}`);
		expect(atLatest.statusCode).toBe(200);
	});
});

function get(db: SessionDbHandle, path: string) {
	const context = { sessionId: db.session.session_id, projectRoot: db.session.project_root, db } as AppServerContext;
	return handleAppServerHttpReadRequest(context, { method: "GET", path });
}
