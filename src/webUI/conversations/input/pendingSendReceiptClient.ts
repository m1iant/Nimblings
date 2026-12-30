import { retryAfterTime } from "../../data/networkRetry";
import type { PendingSend } from "./pendingSendController";
import { enc, requestJson, httpFailure, record, failure, type PreparedConversationCommand } from "./conversationInputTransport";
import { readQueuePage } from "./conversationQueueClient";
import { prepareQueueRunNow } from "./conversationQueueCommands";


/** Receipt lookup never admits work. Only cancellation's durable fence proves an absent input cannot arrive later. */
export async function readPendingSendReceipt(job: Pick<PendingSend, "sessionId" | "id" | "target">, signal?: AbortSignal): Promise<PendingSendReceipt> {
	return pendingSendReceipt(job, false, signal);
}
export async function cancelPendingSendDelivery(job: Pick<PendingSend, "sessionId" | "id" | "target">, signal?: AbortSignal): Promise<PendingSendReceipt> {
	return pendingSendReceipt(job, true, signal);
}
async function pendingSendReceipt(job: Pick<PendingSend, "sessionId" | "id" | "target">, cancel: boolean, signal?: AbortSignal): Promise<PendingSendReceipt> {
	const path = `/sessions/${enc(job.sessionId)}/commands/by-client/${enc(job.id)}`;
	const { response, body } = await requestJson(
		cancel ? `${path}/cancel` : `${path}?conversation_id=${enc(job.target.conversationId)}`,
		cancel ? "command" : "read",
		cancel ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversation_id: job.target.conversationId }) } : { method: "GET" },
		{ signal },
	);
	if (!response.ok) throw httpFailure(cancel ? "command" : "read", response.status, body, retryAfterTime(response.headers.get("retry-after")));
	const row = record(body);
	if (row.status === "cancelled" && row.client_command_id === job.id && row.conversation_id === job.target.conversationId) return { status: "cancelled", ...(typeof row.command_id === "string" ? { commandId: row.command_id } : {}) };
	if (!cancel && row.status === "not_found" && row.client_command_id === job.id && Number.isSafeInteger(row.snapshot_event_seq)) return { status: "absent" };
	if (row.status === "found" || row.status === "accepted") {
		const command = record(row.command), queue = record(command.queue), target = record(command.target);
		const conversationScope = `conversation:${job.target.conversationId}`;
		const isCaptainQuestionnaireAnswer =
			command.command_type === "input.answer" &&
			target.kind === "input_request" &&
			typeof target.input_request_id === "string" &&
			queue.scope === `input:${target.input_request_id}`;
		const matchesType =
			job.target.kind === "captain"
				? (command.command_type === "captain.send_message" && queue.scope === conversationScope) ||
					isCaptainQuestionnaireAnswer
				: (command.command_type === "ainode.send_message" && queue.scope === conversationScope) ||
					((command.command_type === "turn.steer" || command.command_type === "turn.interrupt_and_run") &&
						target.conversation_id === job.target.conversationId);
		if (command.session_id === job.sessionId && typeof command.command_id === "string" && matchesType && ["queued", "applied", "failed", "cancelled"].includes(String(command.command_status)))
			return {
				status: "accepted",
				commandId: command.command_id,
				commandStatus: command.command_status as "queued" | "applied" | "failed" | "cancelled",
				...(isCaptainQuestionnaireAnswer ? { commandType: "input.answer" as const } : {}),
			};
	}
	throw failure(cancel ? "command" : "read", "invalid_response", "invalid_response", cancel ? "same_command" : "retry_read");
}

export async function preparePendingSendRunNow(job: PendingSend, commandId: string, clientCommandId: string, signal: AbortSignal): Promise<PreparedConversationCommand | undefined> {
	const page = await readQueuePage({ sessionId: job.sessionId, queueScope: job.queueScope }, { signal });
	const row = page.items.find(item => item.command_id === commandId);
	if (!row) {
		const receipt = await readPendingSendReceipt(job, signal);
		if (receipt.status === "cancelled" || (receipt.status === "accepted" && receipt.commandStatus !== "queued")) return undefined;
		if (receipt.status !== "accepted" || receipt.commandId !== commandId) throw failure("command", "stale", "interrupt_selected_stale", "refresh_and_review");
	}
	const target = page.execution_target;
	if ((row && row.kind !== "input") || !target?.available) throw failure("command", "stale", "interrupt_target_stale", "refresh_and_review");
	return prepareQueueRunNow({ sessionId: job.sessionId, requestedBy: job.requestedBy, clientCommandId }, {
		queue_scope: job.queueScope, expected_snapshot_event_seq: page.snapshot_event_seq,
		target_command_id: commandId, expected_turn_id: target.expected_turn_id,
		...(target.expected_node_run_id ? { expected_node_run_id: target.expected_node_run_id } : {}),
	});
}

export type PendingSendReceipt =
	| { status: "absent" }
	| { status: "cancelled"; commandId?: string }
	| {
			status: "accepted";
			commandId: string;
			commandStatus: "queued" | "applied" | "failed" | "cancelled";
			commandType?: string;
	  };
