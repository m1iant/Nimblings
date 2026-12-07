import { CommandAdmissionRejectedError, type CommandEffect } from "./commandStore";
import { insertEventInTx } from "../eventInsert";
import { createTurnInTx } from "../conversations/turnWriter";
import { assertNamedAgentTurnExactRetryBoundaryInTx } from "../sessions/executionDependencyFactOwner";
import { namedAgentTurnSql } from "../conversations/namedAgentTurn";
import type { StorageTransaction, StorageReader } from "../types";

/**
 * The Turn-targeted commands' checks and the Resume (`turn.retry_interrupted`) effect, split out of command-store.ts for size. Captain's
 * Turn controls (pause, continue) target a Captain Turn; Resume targets the Turn of a named Agent (Captain's, or a Teammate/Nimbling's direct chat
 * Turn). The calls happen at command time, so the import cycle with command-store.ts holds nothing at load time.
 */

type RetrySource = {
	turn_id: string;
	conversation_id: string;
	input_item_id: string;
	actor_id: string | null;
	parent_turn_id: string | null;
	actor_discriminator: "actor_default_ai_node" | null;
	execution_teammate_id: string | null;
};


export function applyTurnRetry(
	tx: StorageTransaction,
	request: {
		client_command_id: string;
		command_type:
			| "turn.pause"
			| "turn.continue"
			| "turn.retry_interrupted";
		conversation_id: string;
		turn_id: string;
		server_ids?: { command_id?: string; turn_id?: string };
		now?: string;
	},
	at: string,
): CommandEffect {
	const source = tx.sqlite
		.prepare(`
			SELECT turn_id, conversation_id, input_item_id, actor_id, parent_turn_id,
			  actor_discriminator, execution_teammate_id
			FROM turns WHERE turn_id=? AND conversation_id=? AND status='interrupted'
			  AND NOT EXISTS (SELECT 1 FROM turns retry WHERE retry.retry_of_turn_id=turns.turn_id)
		`)
		.get(request.turn_id, request.conversation_id) as RetrySource | null;
	if (!source)
		throw new CommandAdmissionRejectedError(
			"turn_recovery_stale",
			"Interrupted Turn is not retryable.",
		);
	const retryable = tx.sqlite
		.prepare(`
			SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable'
			  AND subject_kind='turn' AND subject_id=?
			ORDER BY event_seq DESC LIMIT 1
		`)
		.get(request.turn_id) as { event_seq: number } | null;
	if (!retryable)
		throw new CommandAdmissionRejectedError(
			"retry_boundary_missing",
			"Retryable boundary is missing.",
		);
	if (tx.sqlite.prepare("SELECT 1 FROM events WHERE caused_by_event_seq=? AND event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')").get(retryable.event_seq))
		throw new CommandAdmissionRejectedError("turn_recovery_stale", "This interrupted boundary was already resolved.");
	try {
		assertNamedAgentTurnExactRetryBoundaryInTx(tx, request.turn_id);
	} catch (error) {
		if (
			error instanceof Error &&
			error.message === `captain_retry_boundary_invalid: ${request.turn_id}`
		) {
			throw new CommandAdmissionRejectedError(
				"retry_boundary_invalid",
				"Retryable boundary no longer qualifies for this Turn.",
			);
		}
		throw error;
	}
	const retry = createTurnInTx(tx, {
		turn_id: request.server_ids?.turn_id,
		conversation_id: source.conversation_id,
		input_item_id: source.input_item_id,
		actor_id: source.actor_id ?? undefined,
		actor_discriminator: source.actor_discriminator ?? undefined,
		retry_of_turn_id: source.turn_id,
		parent_turn_id: source.parent_turn_id ?? undefined,
		execution_teammate_id: source.execution_teammate_id ?? undefined,
		created_at: at,
	});
	insertEventInTx(tx, {
		event_type: "turn.interrupted_retried",
		subject_kind: "turn",
		subject_id: source.turn_id,
		caused_by_event_seq: retryable.event_seq,
		occurred_at: at,
		payload: { retry_turn_id: retry.turn_id },
	});
	return { applied_turn_id: retry.turn_id };
}

export function assertCaptainTurnTarget(
	tx: StorageReader,
	conversationId: string,
	turnId: string,
): void {
	const target = tx.sqlite
		.prepare(`
			SELECT 1 FROM turns t
			JOIN conversations c ON c.conversation_id=t.conversation_id
			JOIN actors a ON a.actor_id=c.owner_actor_id
			WHERE t.turn_id=? AND t.conversation_id=? AND a.actor_kind='captain'
		`)
		.get(turnId, conversationId);
	if (!target) {
		throw new CommandAdmissionRejectedError(
			"turn_stale",
			"Captain Turn selector is mismatched.",
		);
	}
}

/** Resume names the Turn of a named Agent (Captain, or a Teammate/Nimbling's direct chat Turn) in that agent's own Conversation. */
export function assertNamedAgentTurnTarget(
	tx: StorageReader,
	conversationId: string,
	turnId: string,
): void {
	const target = tx.sqlite
		.prepare(`
			SELECT 1 FROM turns t
			JOIN conversations c ON c.conversation_id=t.conversation_id
			JOIN actors a ON a.actor_id=c.owner_actor_id
			WHERE t.turn_id=? AND t.conversation_id=? AND ${namedAgentTurnSql("t", "a")}
		`)
		.get(turnId, conversationId);
	if (!target) {
		throw new CommandAdmissionRejectedError("turn_stale", "Turn selector is mismatched.");
	}
}

/** Abandon is a resolution, never a terminal rewrite, dispatch or opening. */
export function applyTurnAbandon(tx: StorageTransaction, request: {
	conversation_id: string;
	turn_id: string;
	expected_retryable_event_seq: number;
}, at: string): CommandEffect {
	if (!Number.isSafeInteger(request.expected_retryable_event_seq) || request.expected_retryable_event_seq <= 0)
		throw new CommandAdmissionRejectedError("turn_recovery_stale", "This interrupted boundary was already resolved or changed.");
	const boundary = tx.sqlite.prepare(`SELECT e.event_seq FROM events e JOIN turns t ON t.turn_id=e.subject_id
 WHERE e.event_seq=? AND e.event_type='turn.interrupted_retryable' AND e.subject_kind='turn'
 AND t.turn_id=? AND t.conversation_id=? AND t.status='interrupted'
 AND NOT EXISTS(SELECT 1 FROM events resolution WHERE resolution.caused_by_event_seq=e.event_seq AND resolution.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned'))`).get(request.expected_retryable_event_seq, request.turn_id, request.conversation_id);
	if (!boundary)
		throw new CommandAdmissionRejectedError("turn_recovery_stale", "This interrupted boundary was already resolved or changed.");
	insertEventInTx(tx, { event_type: "turn.interrupted_abandoned", subject_kind: "turn", subject_id: request.turn_id, caused_by_event_seq: request.expected_retryable_event_seq, occurred_at: at, payload: {} });
	return {};
}
