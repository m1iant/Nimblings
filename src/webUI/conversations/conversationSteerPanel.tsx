import { readQueryFn } from "../data/readQueryAttempt";
import { useQuery } from "@tanstack/react-query";
import type {
	TurnSteerDTO,
	TurnSteerSummaryDTO,
	TurnSteersDTO,
	TurnSteersRouteParams,
} from "../../server";
import { readClient } from "../data/readClient";
import { qk } from "../data/queryKeys";
import { queueReadRetryDelay, shouldRetryQueueRead } from "./input/conversationInputTransport";

/** Read one complete immutable snapshot, including pending inputs beyond delivered history. */
export async function readConversationSteerPages(
	params: TurnSteersRouteParams,
	signal?: AbortSignal,
	read = readClient.turnSteers,
): Promise<TurnSteersDTO> {
	const first = await read(params, { signal });
	const items = new Map(
		first.items.map((item) => [item.steer_command_id, item]),
	);
	const cursors = new Set<string>();
	let page = first;
	while (page.page.has_more) {
		const cursor = page.page.next_cursor;
		if (!cursor || cursors.has(cursor))
			throw new Error(
				"Pending inputs could not be read. Refresh to try again.",
			);
		cursors.add(cursor);
		page = await read(
			{ ...params, snapshotEventSeq: first.snapshot_event_seq, cursor },
			{ signal },
		);
		if (
			page.snapshot_event_seq !== first.snapshot_event_seq ||
			page.conversation_id !== first.conversation_id ||
			page.session_id !== first.session_id
		)
			throw new Error(
				"The queue changed. Refresh to read the current messages.",
			);
		for (const item of page.items) items.set(item.steer_command_id, item);
	}
	return {
		...first,
		items: [...items.values()],
		page: { limit: first.page.limit, has_more: false },
	};
}

export function useConversationSteers(
	sessionId: string,
	conversationId?: string,
) {
	const params = {
		sessionId,
		conversationId: conversationId ?? "__no_conversation__",
	};
	return useQuery({
		queryKey: qk.steerPage(params),
		queryFn: readQueryFn(({ signal, readClient }) => readConversationSteerPages(params, signal, readClient.turnSteers)),
		enabled: Boolean(conversationId),
		retry: shouldRetryQueueRead,
		retryDelay: queueReadRetryDelay,
	});
}

export function pendingConversationSteers(
	data?: TurnSteersDTO,
	turnId?: string,
): TurnSteerDTO[] {
	return (data?.items ?? [])
		.filter(
			(item) =>
				(item.status === "pending" || item.status === "needs_retarget") &&
				(!turnId || item.target_turn_id === turnId),
		)
		.sort((left, right) => left.accepted_event_seq - right.accepted_event_seq);
}

export function steerStatusText(steer: TurnSteerSummaryDTO): string {
	if (steer.status === "pending") return "Waiting for the next model request";
	if (steer.status === "cancelled") return "Cancelled before delivery";
	if (steer.status === "retargeted") return "Moved to the normal queue";
	if (steer.status === "needs_retarget")
		return "Task ended before this message was delivered.";
	const status = steer.application?.model_operation_status;
	const outcome = steer.application?.model_outcome;
	return status === "crashed" ||
		(outcome !== undefined && outcome !== "success")
		? "Included in a model request that did not complete successfully"
		: "Included in a model request · task completion is shown in the conversation";
}
