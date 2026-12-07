import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { invalidateReadQueries } from "../../data/readInvalidation";
import type { CommandResultDTO } from "../../../core";
import { conversationCommandInvalidations, submitPreparedConversationCommand, type PreparedConversationCommand } from "./conversationInputTransport";
import { conversationTransportFailure, type ConversationTransportError } from "./conversationInputTransport";

/** Independent of the mounted editor; the page-lifetime action owns the pending request. */
export function useConversationCommandExecutor() {
	const client = useQueryClient();
	return useCallback(
		async (prepared: PreparedConversationCommand) => {
			let outcome:
				| CommandResultDTO
				| ConversationTransportError["failure"]
				| undefined;
			try {
				const result = await submitPreparedConversationCommand(prepared);
				outcome = result;
				return result;
			} catch (error) {
				outcome = conversationTransportFailure(error);
				throw error;
			} finally {
				if (outcome)
					void invalidateReadQueries(client, conversationCommandInvalidations(prepared, outcome));
			}
		},
		[client],
	);
}
