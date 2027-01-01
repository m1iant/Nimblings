import {
	ConversationInputError,
	conversationInputText,
	parseStoredConversationInput,
	parseTransportConversationInput,
	type StoredConversationInput,
	type TransportConversationInput,
} from "../../core";
import type { AINodeSendApplyTarget } from "../commands/commandQueueApplicationPolicy";
import { applyQueuedCommand, readCommandByIdSync, readCommandByClientIdSync, submitCommandOwned } from "../commands/commandStore";
import type {
	CommandRecord,
	CommandRequest,
	SubmitCommandResult,
} from "../commands/commandTypes";
import { prepareInputContent } from "../commands/inputContentPreparation";
import { notifySessionExecutionChanged } from "../sessions/sessionExecutionControl";
import type { SessionDbHandle } from "../types";
type InputCommandRequest = Extract<
	CommandRequest,
	{ command_type: "captain.send_message" | "ainode.send_message" }
>;
class ContentConflict extends Error {
	constructor(readonly command: CommandRecord) {
		super("Input differs from the accepted command.");
	}
}
/** Match each message lane's text API; attachments retain their stored part identities. */
export function conversationInputCommandBody(
	commandType: InputCommandRequest["command_type"],
	content: StoredConversationInput,
): InputCommandRequest["input"] {
	return content.parts.every(part => part.type === "text")
		? { text: messageText(commandType, conversationInputText(content.parts)) }
		: { json: content };
}

function messageText(commandType: InputCommandRequest["command_type"], text: string): string {
	return commandType === "captain.send_message" ? text : text.trim();
}
/** Command, Item, Artifact publication and links share the admission transaction. */
export function submitConversationInputCommand(
	db: SessionDbHandle,
	request: InputCommandRequest,
	content: TransportConversationInput | undefined,
	options: {
		aiNodeAdmissionTarget?: AINodeSendApplyTarget;
		maxNodeRunsPerFlowRun?: number | null;
		/** Display names used only when freezing report prose. */
		reportTeammateNames?: ReadonlyMap<string, string>;
	} = {},
): SubmitCommandResult {
	let prepared: ReturnType<typeof prepareInputContent> | undefined;
	try {
		let result = submitCommandOwned(db, request, {
			...options,
			prepareRequest(tx, normalized) {
				if (normalized.command_type !== "captain.send_message" && normalized.command_type !== "ainode.send_message")
					throw new Error("Conversation input admission requires a message command.");
				const existing = readCommandByClientIdSync(
					tx,
					request.client_command_id,
				);
				if (existing && !existing.input_item_id)
					throw new ContentConflict(existing);
				try {
					const incoming = content === undefined ? undefined : parseTransportConversationInput(content);
					const text = incoming
						? incoming.parts.every(part => part.type === "text") ? conversationInputText(incoming.parts) : undefined
						: normalized.input.text;
					if (text !== undefined) {
						const normalizedText = messageText(normalized.command_type, text);
						if (!existing) return { ...normalized, input: { text: normalizedText } } as InputCommandRequest;
						const old = tx.sqlite.prepare("SELECT text_body,json_body FROM conversation_items WHERE item_id=?")
							.get(existing.input_item_id) as { text_body: string | null; json_body: string | null } | undefined;
						if (!old) throw new ContentConflict(existing);
						let original: InputCommandRequest["input"];
						let oldText: string;
						if (old.text_body !== null) {
							original = { text: old.text_body };
							oldText = old.text_body;
						} else {
							if (old.json_body === null) throw new ContentConflict(existing);
							const stored = parseStoredConversationInput(JSON.parse(old.json_body));
							if (!stored.parts.every(part => part.type === "text")) throw new ContentConflict(existing);
							original = { json: stored };
							oldText = conversationInputText(stored.parts);
						}
						if (messageText(normalized.command_type, oldText) !== normalizedText) throw new ContentConflict(existing);
						// Keep the accepted hash's representation; the command store still checks every other parameter.
						return { ...normalized, input: original } as InputCommandRequest;
					}
					if (!incoming) return normalized;
					prepared = prepareInputContent(
						db,
						tx,
						incoming,
						{ targetConversationId: normalized.conversation_id, existingItemId: existing?.input_item_id ?? undefined,
							allowRestartReport: true, reportTeammateNames: options.reportTeammateNames },
					);
				} catch (error) {
					if (existing && error instanceof ConversationInputError)
						throw new ContentConflict(existing);
					throw error;
				}
				if (existing) {
					const legacy = tx.sqlite
						.prepare("SELECT text_body FROM conversation_items WHERE item_id=?")
						.get(existing.input_item_id) as
						| { text_body: string | null }
						| undefined;
					if (legacy?.text_body != null)
						return {
							...normalized,
							input: { text: legacy.text_body },
						} as InputCommandRequest;
				}
				return {
					...normalized,
					input: { json: prepared.stored },
				} as InputCommandRequest;
			},
			afterAccepted(tx, command) {
				prepared?.publish(tx, command);
			},
		});
		if (content !== undefined && result.kind === "accepted" && request.command_type === "captain.send_message" && request.captain_pending_turn?.choice === "resume_with_report") {
            applyQueuedCommand(db,result.command.command_id,{turn_id:`turn_${result.command.command_id}`},request.now);
            result={...result,command:readCommandByIdSync(db,result.command.command_id)!};
        }
        if (result.kind === "accepted" || result.kind === "idempotent")
			notifySessionExecutionChanged(db);
		return result;
	} catch (error) {
		if (error instanceof ContentConflict)
			return {
				kind: "conflict",
				existing_command_id: error.command.command_id,
				existing_request_hash: error.command.request_hash,
			};
		if (error instanceof ConversationInputError)
			return { kind: "rejected", code: error.code, message: error.message };
		throw error;
	} finally {
		prepared?.releaseUncommitted();
	}
}
