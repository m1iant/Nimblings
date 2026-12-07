import { expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { createAppServerHttpReadRouter } from "../../../../../server/http/readRouter";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import {
	ensureCaptainActorConversation,
	startToolInvocation,
	startTurn,
} from "../../../../../storage";
import { admitConversationTurn } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

it("returns the complete Operation stored-fact failure response for a missing input-request subtype", async () => {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_captain",
		created_at: "2026-05-23T02:10:00.000Z",
	});
	admitConversationTurn(db, {
		commandId: "command_missing_subtype",
		itemId: "item_missing_subtype",
		turnId: "turn_missing_subtype",
		text: "Create a deliberately incomplete subtype.",
		at: "2026-05-23T02:10:01.000Z",
	});
	startTurn(db, "turn_missing_subtype", "2026-05-23T02:10:02.000Z");
	startToolInvocation(db, {
		tool_invocation_id: "tool_invocation_missing_subtype",
		tool_id: "tool:user.input_request",
		direct: {
			turn_id: "turn_missing_subtype",
			input: { prompt: "Missing current subtype." },
		},
		created_at: "2026-05-23T02:10:03.000Z",
	});
	// A not-yet-asked starting tool is valid (c643fb0a). Preserve the original
	// corruption check: a running questionnaire must have its InputRequest.
	db.transaction((tx) => transitionOperationRunningInTx(tx,
		"tool_invocation_missing_subtype", "2026-05-23T02:10:04.000Z"));
	const router = createAppServerHttpReadRouter({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
	} as AppServerContext);
	const response = await router.handle({
		method: "GET",
		path: `/sessions/${db.session.session_id}/operations/tool_invocation_missing_subtype`,
	});

	expect({ statusCode: response.statusCode, body: JSON.parse(response.body) }).toEqual({
		statusCode: 500,
		body: {
			status: "stored_fact_error",
			session_id: "session_test",
			operation_id: "tool_invocation_missing_subtype",
			error: {
				code: "operation_stored_fact_invalid",
				message: "Stored operation facts could not be materialized.",
			},
		},
	});
});
