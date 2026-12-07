import { describe, expect, it } from "vitest";
import { readSessionPage, type AppServerContext } from "../../../../../server";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { closeConversation, createSidebarNimbling, ensureCaptainActorConversation, ensureTeammateConversation, type SessionDbHandle } from "../../../../../storage";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

function contextFor(db: SessionDbHandle): AppServerContext {
	return { db, sessionId: db.session.session_id } as AppServerContext;
}

function patchAvatar(context: AppServerContext, conversationId: string, avatarId: unknown, sessionId = context.sessionId) {
	return handleAppServerHttpMutationRequest(context, {
		method: "PATCH",
		path: `/sessions/${sessionId}/conversations/${conversationId}/avatar`,
		body: JSON.stringify({ avatar_id: avatarId }),
	});
}

describe("Session conversation avatars", () => {
	it("keeps Captain and Nimbling choices in their Session after reopening, and restores Automatic", async () => {
		const db = await openTempSessionDb("session_avatars");
		const context = contextFor(db);
		const captain = ensureCaptainActorConversation(db).conversation_id;
		const first = createSidebarNimbling(db).conversation_id;
		const second = createSidebarNimbling(db).conversation_id;
		const captainAvatar = "captain-01";
		const nimblingAvatar = "nimbling-lantern-helper";
		expect((await readSessionPage(context)).conversation_avatar_ids).toBeUndefined();
		expect((await patchAvatar(context, captain, captainAvatar)).statusCode).toBe(200);
		expect((await patchAvatar(context, first, nimblingAvatar)).statusCode).toBe(200);

		const otherDb = await openTempSessionDb("other_session_avatars");
		ensureCaptainActorConversation(otherDb);
		expect((await readSessionPage(contextFor(otherDb))).conversation_avatar_ids).toBeUndefined();

		const reopened = contextFor(await reopenTempSessionDb(db));
		expect((await readSessionPage(reopened)).conversation_avatar_ids).toEqual({ [captain]: captainAvatar, [first]: nimblingAvatar });
		expect((await patchAvatar(reopened, second, "nimbling-lantern-wave")).statusCode).toBe(200);
		expect((await patchAvatar(reopened, first, null)).statusCode).toBe(200);
		expect((await readSessionPage(reopened)).conversation_avatar_ids).toEqual({ [captain]: captainAvatar, [second]: "nimbling-lantern-wave" });
	});

	it("rejects another role's portrait, a closed conversation, and a target outside the Session", async () => {
		const db = await openTempSessionDb("avatar_authority");
		const context = contextFor(db);
		const captain = ensureCaptainActorConversation(db).conversation_id;
		const nimbling = createSidebarNimbling(db).conversation_id;
		const teammate = ensureTeammateConversation(db, { teammate_id: "reviewer" }).conversation_id;
		const avatar = "nimbling-lantern-helper";
		expect((await patchAvatar(context, captain, avatar)).statusCode).toBe(400);
		expect((await patchAvatar(context, teammate, avatar)).statusCode).toBe(409);
		expect((await patchAvatar(context, nimbling, avatar, "another_session")).statusCode).toBe(404);
		expect((await patchAvatar(context, "missing_conversation", avatar)).statusCode).toBe(404);
		expect((await patchAvatar(context, nimbling, 1)).statusCode).toBe(400);
		expect((await patchAvatar(context, nimbling, avatar)).statusCode).toBe(200);
		closeConversation(db, nimbling);
		expect((await patchAvatar(context, nimbling, null)).statusCode).toBe(409);
		expect((await readSessionPage(context)).conversation_avatar_ids).toEqual({ [nimbling]: avatar });
	});
});
