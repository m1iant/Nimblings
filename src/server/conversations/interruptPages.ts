import type { StorageTransaction, StorageReader } from "../../storage";
import {
	readConversationInterruptTargetSync,
	type TurnInterruptSummary,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	InterruptExecutionTargetDTO,
	TurnInterruptErrorDTO,
	TurnInterruptSummaryDTO,
} from "./interruptRouteContracts";

export function interruptSummaryDTO(
	summary: TurnInterruptSummary,
): TurnInterruptSummaryDTO {
	const { cleanup, ...transition } = summary;
	return {
		...transition,
		cleanup: {
			status: cleanup.status,
			...(cleanup.required_event_seq === undefined
				? {}
				: { required_event_seq: cleanup.required_event_seq }),
			...(cleanup.prepared_event_seq === undefined
				? {}
				: { prepared_event_seq: cleanup.prepared_event_seq }),
			...(cleanup.failure_codes?.length
				? {
						failure_codes: [
							...new Set(cleanup.failure_codes.map(safeFailureCode)),
						],
					}
				: {}),
		},
	};
}

export function readQueueExecutionTargetDTO(
	context: AppServerContext,
	tx: StorageReader,
	queueScope: string,
): InterruptExecutionTargetDTO {
	if (!queueScope.startsWith("conversation:"))
		return { available: false, reason: "graph_run_not_interruptible" };
	const target = readConversationInterruptTargetSync(
		tx,
		queueScope.slice("conversation:".length),
	);
	if (!target.available)
		return { available: false, reason: safeFailureCode(target.reason) };
	if (
		context.interruptExecutionService?.supports({
			conversationId: target.conversation_id,
			turnId: target.expected_turn_id,
			...(target.node_run_id ? { nodeRunId: target.node_run_id } : {}),
		}) !== true
	)
		return { available: false, reason: "interrupt_runtime_unavailable" };
	return {
		available: true,
		kind: target.kind,
		conversation_id: target.conversation_id,
		expected_turn_id: target.expected_turn_id,
		...(target.node_run_id ? { expected_node_run_id: target.node_run_id } : {}),
		...(target.flow_run_id ? { flow_run_id: target.flow_run_id } : {}),
		...(target.graph_snapshot_id
			? { graph_snapshot_id: target.graph_snapshot_id }
			: {}),
		...(target.graph_node_id ? { graph_node_id: target.graph_node_id } : {}),
		...(target.attempt === undefined ? {} : { attempt: target.attempt }),
	};
}

export function interruptRouteError(
	sessionId: string,
	status: TurnInterruptErrorDTO["status"],
	code: string,
	message: string,
): TurnInterruptErrorDTO {
	return { status, session_id: sessionId, error: { code, message } };
}

function safeFailureCode(code: string): string {
	return /^[A-Za-z0-9_.:-]{1,128}$/.test(code) ? code : "interrupt_unavailable";
}
