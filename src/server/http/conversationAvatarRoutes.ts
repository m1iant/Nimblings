import { randomUUID } from "node:crypto";
import { z } from "zod";
import { publishConversationTargetUpdated } from "../live/publish";
import { readConversationSync, setConversationAvatarInTx } from "../../storage";
import { CAPTAIN_ICON_IDS, NIMBLING_ICON_IDS } from "../../teammateIcons";
import { bareNotFoundResponse } from "./errorResponses";
import { jsonResponse } from "./jsonResponse";
import type { MutationHandlers } from "./mutationHandlers";
import type { APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { isStableId } from "./routeBodyPrimitives";

const conversationAvatarPatch = z.object({ avatar_id: z.string().nullable() }).strict();

export const conversationAvatarMutationHandlers = {
	conversation_avatar: (context, { sessionId, conversationId }, request) => {
		if (sessionId !== context.sessionId || !isStableId(conversationId)) return bareNotFoundResponse();
		if (request.query.size) return jsonResponse(400, { status: "invalid_request", message: "Avatar selection does not accept query fields." });
		let body: unknown;
		try {
			body = JSON.parse(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body ?? undefined));
		} catch {
			return jsonResponse(400, { status: "invalid_request", code: "malformed_json", message: "Request body must be valid JSON." });
		}
		const patch = conversationAvatarPatch.safeParse(body);
		if (!patch.success) return jsonResponse(400, { status: "invalid_request", message: "Supply an avatar ID or null for Automatic." });
		const avatarId = patch.data.avatar_id;
		const result = context.db.transaction(tx => {
			const conversation = readConversationSync(tx, conversationId);
			if (!conversation) return "missing";
			const kind = conversation.owner.kind === "actor" ? conversation.owner.actor_kind : undefined;
			const options = kind === "captain" ? CAPTAIN_ICON_IDS : kind === "nimbling" ? NIMBLING_ICON_IDS : undefined;
			if (!options || conversation.closed_at) return "read_only";
			if (avatarId !== null && !options.some(id => id === avatarId)) return "invalid_avatar";
			return setConversationAvatarInTx(tx, conversationId, avatarId) ? "changed" : "saved";
		});
		if (result === "missing") return bareNotFoundResponse();
		if (result === "read_only") return jsonResponse(409, { status: "conflict", message: "Avatar selection is unavailable for this conversation." });
		if (result === "invalid_avatar") return jsonResponse(400, { status: "invalid_request", message: "Choose an avatar for this agent's role." });
		if (result === "changed") publishConversationTargetUpdated(context, { conversationId, serverMessageId: `conversation_avatar:${randomUUID()}` });
		return jsonResponse(200, { status: "ok", avatar_id: avatarId });
	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_AGENT_MUTATION_ROUTE_CATALOG>, "conversation_avatar">;
