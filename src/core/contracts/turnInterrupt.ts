import { z } from "zod";
import {
	parseTransportConversationInput,
	type TransportConversationInput,
} from "./conversationInput";

export const TURN_INTERRUPT_COMMAND_TYPES = [
	"turn.interrupt_and_run",
	"queue.item.run_now",
] as const;
export type TurnInterruptCommandType =
	(typeof TURN_INTERRUPT_COMMAND_TYPES)[number];
export type TurnInterruptRequest = {
	client_command_id: string;
	conversation_id: string;
	expected_turn_id: string;
	expected_node_run_id?: string;
	input_content: TransportConversationInput;
	now?: string;
};
export type QueueRunNowRequest = {
	client_command_id: string;
	queue_scope: string;
	target_command_id: string;
	expected_snapshot_event_seq: number;
	expected_turn_id: string | null;
	expected_node_run_id?: string;
	now?: string;
};
const id = z
	.string()
	.min(1)
	.max(2048)
	.refine(
		(value) =>
			value.trim().length > 0 && ![...value].some((c) => c.charCodeAt(0) < 32),
	);
const seq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const target = {
	expected_turn_id: id.nullable(),
	expected_node_run_id: id.optional(),
	now: id.optional(),
};
const fresh = z
	.object({
		client_command_id: id,
		conversation_id: id,
		...target,
		expected_turn_id: id,
		input_content: z.unknown(),
	})
	.strict();
const selected = z
	.object({
		client_command_id: id,
		queue_scope: id,
		target_command_id: id,
		expected_snapshot_event_seq: seq,
		...target,
	})
	.strict();
export function parseTurnInterruptRequest(
	value: unknown,
): TurnInterruptRequest {
	const row = fresh.parse(value);
	return {
		...row,
		input_content: parseTransportConversationInput(row.input_content),
	};
}
export function parseQueueRunNowRequest(value: unknown): QueueRunNowRequest {
	return selected.parse(value);
}

export const turnInterruptCleanupScopeSchema = z
	.object({
		turn_ids: z.array(id).max(10000),
		node_run_ids: z.array(id).max(10000),
		operations: z
			.array(
				z
					.object({
						operation_id: id,
						operation_kind: z.enum(["model", "tool", "typescript", "shell"]),
					})
					.strict(),
			)
			.max(100000),
	})
	.strict();
export type TurnInterruptCleanupScope = z.infer<
	typeof turnInterruptCleanupScopeSchema
>;
export const turnInterruptTransitionSchema = z
	.object({
		command_type: z.enum(TURN_INTERRUPT_COMMAND_TYPES),
		conversation_id: id,
		old_turn_id: id.optional(),
		replacement_turn_id: id,
		input_command_id: id,
		input_item_id: id,
		selected_command_id: id.optional(),
		actor_id: id.optional(),
		actor_discriminator: z.literal("actor_default_ai_node").optional(),
		execution_teammate_id: id.optional(),
		node_run_id: id.optional(),
		flow_run_id: id.optional(),
		graph_snapshot_id: id.optional(),
		graph_node_id: id.optional(),
		attempt: z.number().int().positive().optional(),
	})
	.strict();
export type TurnInterruptTransition = z.infer<
	typeof turnInterruptTransitionSchema
>;
export const turnInterruptRequiredSchema = z
	.object({ transition_event_seq: seq, scope: turnInterruptCleanupScopeSchema })
	.strict();
export const turnInterruptCleanupStepSchema = z
	.object({ required_event_seq: seq, scope: turnInterruptCleanupScopeSchema })
	.strict();
export const turnInterruptCleanupProgressSchema = turnInterruptCleanupStepSchema
	.extend({ completed_keys: z.array(id).max(110000) })
	.strict();
export const turnInterruptCleanupRetrySchema = turnInterruptCleanupStepSchema
	.extend({
		failure_codes: z
			.array(
				z
					.string()
					.min(1)
					.max(128)
					.regex(/^[a-zA-Z0-9_.:-]+$/u),
			)
			.min(1)
			.max(32),
	})
	.strict();

export type TurnInterruptSummary = TurnInterruptTransition & {
	interrupt_command_id: string;
	transition_event_seq: number;
	cleanup: {
		status: "not_required" | "pending" | "prepared" | "retry_required";
		completed_keys: string[];
		required_event_seq?: number;
		prepared_event_seq?: number;
		scope?: TurnInterruptCleanupScope;
		failure_codes?: string[];
	};
};
export type InterruptExecutionTarget =
	| { available: false; reason: string }
	| {
			available: true;
			kind: "captain" | "ainode";
			conversation_id: string;
			expected_turn_id: string | null;
			actor_id?: string;
			actor_discriminator?: "actor_default_ai_node";
			execution_teammate_id?: string;
			node_run_id?: string;
			flow_run_id?: string;
			graph_snapshot_id?: string;
			graph_node_id?: string;
			attempt?: number;
	  };
export class TurnInterruptCleanupPendingError extends Error {
	readonly code = "interrupt_cleanup_pending";
	constructor(
		readonly commandId: string,
		readonly replacementTurnId: string,
	) {
		super(
			"Exact interruption cleanup must finish before replacement execution.",
		);
		this.name = "TurnInterruptCleanupPendingError";
	}
}
