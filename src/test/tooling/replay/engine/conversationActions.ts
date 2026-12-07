import { buildQueueGuideRequest } from "./batch3ActionRequest";
import { resolveQueuedGuide } from "./batch3ActionResolution";
import { createActionDeadline, type ActionDeadline } from "./waitObserver";
import { resolveTeammateOwner } from "./batch2ActionResolution";
import { buildTeammateOpenRequest, buildFirstTeammateMessageRequest } from "./batch2ActionRequest";
import type { WebUIAction } from "../webuiActionSchema";
import { isChannelConversationReference, isChannelTurnReference } from "./scenarioAsyncContracts";
import type { ScenarioConversationOwner } from "./teammateDirectChannel";
import type { AppServerRequest } from "./runtime";
import { buildCaptainPromptRequest, buildTeammateQueueRequest, buildInterruptRequest } from "./batch1ActionRequest";

export async function executeConversationAction(input: {
	action: WebUIAction; session_id: string;
	request(request: AppServerRequest): Promise<unknown>;
	read?(request: AppServerRequest & { method: "GET" }): Promise<unknown>;
	deadline?: ActionDeadline;
	resolve_channel(channelId: string): ScenarioConversationOwner;
	resolve_turn(channelId: string, ordinal: number): { turn_id: string; conversation_id: string; status: string };
}): Promise<Record<string, unknown>> {
	const { action } = input;
	const reference = "ref" in action.target ? action.target.ref : undefined;
	if (!isChannelConversationReference(reference) && !isChannelTurnReference(reference)) throw new Error("Graph-free actions require an exact channel reference.");
	let owner = input.resolve_channel(reference.channel_id);
	const existingConversation = Boolean(owner.conversation_id);
	const prefix = `/sessions/${encodeURIComponent(input.session_id)}`;
	const envelope = (payload: Record<string, unknown>) => ({ client_command_id: `normalized_${action.action_id.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`, payload });
	if (action.kind === "conversation.message.submit" && action.payload.mode === "guide") {
		if (!owner.conversation_id || !owner.actor_id || !input.read) throw new Error("Guide requires an existing Conversation owner and a public read entry.");
		const turn = isChannelTurnReference(reference) ? input.resolve_turn(reference.channel_id, reference.turn_ordinal) : undefined;
		if (!turn || turn.conversation_id !== owner.conversation_id || !["running", "waiting_tool", "waiting_agent"].includes(turn.status))
			throw new Error("Guide requires its exact running graph-free Turn.");
		if (typeof action.payload.text !== "string") throw new Error("Guide message text is unavailable.");
		const requestedBy = { actor_id: owner.actor_id, conversation_id: owner.conversation_id };
		const enqueue = (reference.channel_id === "captain" ? buildCaptainPromptRequest : buildTeammateQueueRequest)({
			session_id: input.session_id, conversation_id: owner.conversation_id, requested_by: requestedBy, text: action.payload.text,
			// Disjoint from all normalized_ action identities; encoding preserves original action identity.
			client_command_id: `normalized-guide-enqueue:${encodeURIComponent(action.action_id)}`,
		});
		const deadline = input.deadline ?? createActionDeadline({ action_id: action.action_id, timeout_ms: action.timeout_ms });
		const receipt = await input.request(enqueue);
		const queued = await resolveQueuedGuide({ session_id: input.session_id, conversation_id: owner.conversation_id,
			turn_id: turn.turn_id, isCaptain: reference.channel_id === "captain", receipt, read: input.read,
			deadline,
		});
		return await input.request(buildQueueGuideRequest({ session_id: input.session_id,
			client_command_id: envelope({}).client_command_id, requested_by: requestedBy, queued })) as Record<string, unknown>;
	}
	if (!owner.conversation_id && owner.teammate_id) {
		if (typeof action.payload.text !== "string") throw new Error("Teammate message text is unavailable.");
		const created = await input.request({ ...buildTeammateOpenRequest({ session_id: input.session_id, client_command_id: envelope({}).client_command_id, teammate_id: owner.teammate_id }),
			page_action_plan: { kind: "teammate-first", session_id: input.session_id, client_command_id: envelope({}).client_command_id, text: action.payload.text } });
		owner = { ...owner, ...resolveTeammateOwner(created) };
	}
	if (!owner.conversation_id) throw new Error("Channel Conversation is not available.");
	const conversationPath = `${prefix}/conversations/${encodeURIComponent(owner.conversation_id)}`;
	if (!owner.actor_id) throw new Error("Channel Actor is not available.");
	const requestedBy = { actor_id: owner.actor_id, conversation_id: owner.conversation_id };
	const turn = isChannelTurnReference(reference) ? input.resolve_turn(reference.channel_id, reference.turn_ordinal) : undefined;
	if (turn && turn.conversation_id !== owner.conversation_id) throw new Error("Turn does not belong to the channel Conversation.");
	let path: string;
	let payload: Record<string, unknown>;
	let builtRequest: AppServerRequest | undefined;
	if (action.kind === "conversation.message.submit") {

		if (action.payload.mode !== "queue" || turn) throw new Error("Ordinary messages require a Conversation channel and queue mode.");
		path = reference.channel_id === "captain" ? `${prefix}/captain-turns` : `${conversationPath}/agent-messages`;
		payload = { message: action.payload.text };
		if (reference.channel_id === "captain") {
			if (typeof action.payload.text !== "string") throw new Error("Captain message text is unavailable.");
			builtRequest = buildCaptainPromptRequest({ session_id: input.session_id, client_command_id: envelope({}).client_command_id,
				conversation_id: owner.conversation_id, requested_by: requestedBy, text: action.payload.text });
		}
		if (reference.channel_id !== "captain") {
			const text = action.payload.text;
			if (typeof text !== "string") throw new Error("Teammate message text is unavailable.");
			builtRequest = (existingConversation ? buildTeammateQueueRequest : buildFirstTeammateMessageRequest)({
				session_id: input.session_id, client_command_id: envelope({}).client_command_id,
				conversation_id: owner.conversation_id, requested_by: requestedBy, text,
			});
		}
	} else {
		if (!turn) throw new Error("Interrupt requires an exact Turn coordinate.");
		if (action.kind === "conversation.interrupt") {
			path = `${conversationPath}/pause`;
			payload = { expected_turn_id: turn.turn_id, requested_by: requestedBy };
			builtRequest = buildInterruptRequest({
				session_id: input.session_id, client_command_id: envelope({}).client_command_id,
				conversation_id: owner.conversation_id, turn_id: turn.turn_id, requested_by: requestedBy,
			});
		} else throw new Error("Unsupported graph-free Conversation action.");
	}
	return await input.request(builtRequest ?? { method: "POST", path, body: envelope(payload) }) as Record<string, unknown>;
}
