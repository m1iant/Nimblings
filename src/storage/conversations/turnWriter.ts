import { assertTurnStartAdmissionInTx } from "../sessions/runtimeAdmissionRules";
import { attachReopenReportSectionInTx } from "../reopening/reopenHandbackDelivery";
import {
	assertTurnInterruptStartAllowedInTx,
} from "./turnInterruptState";
import {
	TurnSteerContinuationRequiredError,
	assistantTextMatchesItems,
} from "../../core";
import { readPendingTurnSteersSync } from "./turnSteerState";
import { readBoundNodeKindInTx } from "../graphs/boundGraphSnapshotPolicy";
import { insertEventInTx } from "../eventInsert";
import {
	assertNamedAgentTurnExactRetryBoundaryInTx,
	assertTurnClosureSettledInTx,
	recomposeExecutionDependenciesInTx,
	settleTurnPauseInTx,
} from "../sessions/executionDependencyFactOwner";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import {
	newStorageId,
	nowIso,
} from "../utils";
import {
	requireOne,
} from "../writeChecks";
import { turnTerminalPayloadSchema, type TurnTerminalDiagnostics } from "./turnTerminalDiagnostics";
import {
	appendAcceptedItemInTx,
} from "./conversationItemWriter";

export type CreateTurnInput = {
	turn_id?: string;
	conversation_id: string;
	input_item_id: string;
	actor_id?: string;
	actor_discriminator?: "actor_default_ai_node";
	node_run_id?: string;
	parent_turn_id?: string;
	retry_of_turn_id?: string;
	execution_teammate_id?: string;
	created_at?: string;
};

export function createTurnInTx(
	tx: StorageTransaction,
	input: CreateTurnInput,
): { turn_id: string; ready_event_seq: number } {
	if (
		(input.actor_id === undefined) ===
		(input.actor_discriminator === undefined)
	) {
		throw new Error("Turn requires exactly one Actor owner representation.");
	}
	const turnId = input.turn_id ?? newStorageId("turn");
	const createdAt = input.created_at ?? nowIso();
	const next = tx.sqlite
		.prepare(`
			SELECT COALESCE(MAX(turn_ordinal), 0) + 1 AS turn_ordinal
			FROM turns WHERE conversation_id = ?
		`)
		.get(input.conversation_id) as { turn_ordinal: number };
	const ready = insertEventInTx(tx, {
		event_type: "turn.ready",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: createdAt,
		payload: {},
	}).event_seq;
	tx.sqlite
		.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, actor_discriminator,
			  node_run_id, parent_turn_id, retry_of_turn_id, execution_teammate_id,
			  ready_event_seq, status, turn_ordinal, created_at, started_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
		.run(
			turnId,
			input.conversation_id,
			input.input_item_id,
			input.actor_id ?? null,
			input.actor_discriminator ?? null,
			input.node_run_id ?? null,
			input.parent_turn_id ?? null,
			input.retry_of_turn_id ?? null,
			input.execution_teammate_id ?? null,
			ready,
			"queued",
			next.turn_ordinal,
			createdAt,
			null,
		);
	return { turn_id: turnId, ready_event_seq: ready };
}

export function startTurn(
	db: SessionDbHandle,
	turnId: string,
	startedAt = nowIso(),
): void {
	db.transaction((tx) => startTurnInTx(tx, turnId, startedAt));
}

export function startTurnInTx(
	tx: StorageTransaction,
	turnId: string,
	startedAt = nowIso(),
): void {
	assertTurnStartAdmissionInTx(tx, turnId);
	const result = tx.sqlite
		.prepare(`
			UPDATE turns SET status = 'running',
			  started_at = COALESCE(started_at, ?)
			WHERE turn_id = ? AND status = 'queued'
			  AND (
			    node_run_id IS NULL OR EXISTS (
			      SELECT 1 FROM node_runs n JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
			      WHERE n.node_run_id=turns.node_run_id AND n.status='running'
			        AND f.status IN ('running','waiting_input','waiting_agent','waiting_tool')
			    )
			  )
		`)
		.run(startedAt, turnId);
	requireOne(result.changes, `turn_dispatch_fenced: ${turnId}`);
	insertEventInTx(tx, {
		event_type: "turn.running",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: startedAt,
		payload: {},
	});
	attachReopenReportSectionInTx(tx, turnId, startedAt);
}

export type TeammateTurnLaneFact =
	| {
			kind: "acquired";
			turn_id: string;
			actor_id: string | null;
			execution_teammate_id: string | null;
	  }
	| {
			kind: "queued";
			turn_id: string;
			execution_teammate_id: string;
			ahead_turn_id?: string;
	  };

/** Owns the durable FIFO check and queued-to-running Turn transition. */
export function acquireTeammateTurnLaneFact(
	tx: StorageTransaction,
	input: {
		turn_id: string;
		memory_occupant_turn_id?: string;
		started_at?: string;
	},
): TeammateTurnLaneFact {
	assertTurnInterruptStartAllowedInTx(tx, input.turn_id);
	const turn = tx.sqlite
		.prepare(`
			SELECT turn_id, actor_id, execution_teammate_id, status, conversation_id
			FROM turns WHERE turn_id=?
		`)
		.get(input.turn_id) as
		| {
				turn_id: string;
				actor_id: string | null;
				execution_teammate_id: string | null;
				status: string;
				conversation_id: string;
		  }
		| undefined;
	if (turn?.status !== "queued") {
		throw new Error(`teammate_lane_turn_not_queued: ${input.turn_id}`);
	}
	const teammateId = turn.execution_teammate_id;
	if (teammateId) {
		// Queued Turns of one Teammate run in Conversation order: a node Turn
		// that returns to the queue after input or Continue keeps its place ahead
		// of later chat or spawned Turns, the same order the agent runtime uses.
		// Within one Conversation the order is the order the work was accepted (the Items the Turns were made from),
		// which is also the order of an accepted message waiting in its queue: a notice accepted before a task handed to
		// the Teammate later runs first even though its Turn was created later. Across Conversations it is Turn order.
		const ahead = findQueuedTurnAheadInTx(tx, teammateId, input.turn_id, turn.conversation_id);
		// A Teammate works on one Turn at a time: a Turn that is running or
		// waiting (for input, a child agent or a tool) still holds the lane; a
		// paused Turn has let go.
		const durableOccupant = findTeammateLaneOccupantInTx(tx, teammateId, input.turn_id);
		const memoryOccupant = input.memory_occupant_turn_id;
		if (
			ahead ||
			durableOccupant ||
			(memoryOccupant && memoryOccupant !== input.turn_id)
		) {
			return {
				kind: "queued",
				turn_id: input.turn_id,
				execution_teammate_id: teammateId,
				ahead_turn_id:
					durableOccupant?.turn_id ?? memoryOccupant ?? ahead?.turn_id,
			};
		}
	}
	startTurnInTx(tx, input.turn_id, input.started_at);
	return {
		kind: "acquired",
		turn_id: input.turn_id,
		actor_id: turn.actor_id,
		execution_teammate_id: teammateId,
	};
}

/** The earliest queued Turn of this Teammate that must run before turnId. */
function findQueuedTurnAheadInTx(
	tx: StorageReader,
	teammateId: string,
	turnId: string,
	conversationId: string,
): { turn_id: string } | undefined {
	return tx.sqlite
		.prepare(`
				SELECT other.turn_id FROM turns other
				WHERE other.execution_teammate_id=? AND other.status='queued' AND other.turn_id<>?
				  AND CASE WHEN other.conversation_id=?
				    THEN COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=other.input_item_id), 0)
				         < COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=(SELECT input_item_id FROM turns WHERE turn_id=?)), 0)
				      OR (COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=other.input_item_id), 0)
				         = COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=(SELECT input_item_id FROM turns WHERE turn_id=?)), 0)
				         AND other.turn_ordinal < (SELECT turn_ordinal FROM turns WHERE turn_id=?))
				    ELSE other.turn_ordinal < (SELECT turn_ordinal FROM turns WHERE turn_id=?)
				         OR (other.turn_ordinal = (SELECT turn_ordinal FROM turns WHERE turn_id=?) AND other.turn_id < ?)
				  END
				ORDER BY other.turn_ordinal, other.turn_id LIMIT 1
			`)
		.get(
			teammateId, turnId, conversationId,
			turnId, turnId, turnId,
			turnId, turnId, turnId,
		) as { turn_id: string } | undefined;
}

/** A running or waiting Turn of this Teammate other than turnId. */
function findTeammateLaneOccupantInTx(
	tx: StorageReader,
	teammateId: string,
	turnId: string,
): { turn_id: string } | undefined {
	return tx.sqlite
		.prepare(`
				SELECT turn_id FROM turns
				WHERE execution_teammate_id=? AND turn_id<>?
				  AND status IN ('running','pausing','waiting_input','waiting_agent','waiting_tool')
				ORDER BY turn_id LIMIT 1
			`)
		.get(teammateId, turnId) as { turn_id: string } | undefined;
}

export function settleTurnPaused(
	db: SessionDbHandle,
	turnId: string,
	at = nowIso(),
): void {
	db.transaction((tx) => settleTurnPauseInTx(tx, turnId, at));
}

export type TerminalizeTurnInput = {
	turn_id: string;
	status: "completed" | "failed" | "cancelled" | "interrupted";
	diagnostics?: TurnTerminalDiagnostics;
	terminal_at?: string;
};

export function terminalizeTurn(
	db: SessionDbHandle,
	input: TerminalizeTurnInput,
): void {
	db.transaction((tx) => terminalizeTurnInTx(tx, input));
}

export function completeTurnWithAssistantOutput(
	db: SessionDbHandle,
	input: {
		turn_id: string;
		status: "completed" | "failed";
		/** An existing final answer may settle when the Teammate has no calls left for pending Guide. */
		steer_budget_exhausted?: true;
		diagnostics?: TurnTerminalDiagnostics;
		assistant?: {
			item_id?: string;
			conversation_id: string;
			text: string;
			model_call_id?: string;
		};
		terminal_at?: string;
	},
): { assistant_item_id?: string } {
	const result = db.transaction((tx) => {
		turnTerminalPayloadSchema.parse({ status: input.status, diagnostics: input.diagnostics });
		let assistantItemId: string | undefined;
		if (input.assistant) {
			assistantItemId = input.assistant.model_call_id
				? exactModelAssistantItemInTx(tx, {
						turn_id: input.turn_id,
						conversation_id: input.assistant.conversation_id,
						model_call_id: input.assistant.model_call_id,
						text: input.assistant.text,
					})
				: undefined;
			if (
				input.assistant.model_call_id &&
				!assistantItemId &&
				input.status !== "failed"
			) {
				throw new Error(
					"A Captain ModelCall without a response can settle only a failed Turn.",
				);
			}
			if (!assistantItemId) {
				assistantItemId = appendAcceptedItemInTx(tx, {
					item_id: input.assistant.item_id,
					conversation_id: input.assistant.conversation_id,
					item_kind: "assistant_output",
					text_body: input.assistant.text,
					producer_turn_id: input.turn_id,
					created_at: input.terminal_at,
				}).item_id;
			}
		}
		if (input.status === "completed" && !input.steer_budget_exhausted && readPendingTurnSteersSync(tx, input.turn_id).length) return { steer_continuation: true as const };
		terminalizeTurnInTx(tx, {
			turn_id: input.turn_id,
			status: input.status,
			diagnostics: input.diagnostics,
			terminal_at: input.terminal_at,
		});
		return { assistant_item_id: assistantItemId };
	});
	if ("steer_continuation" in result) throw new TurnSteerContinuationRequiredError(input.turn_id);
	return result;
}

function exactModelAssistantItemInTx(
	tx: StorageReader,
	input: {
		turn_id: string;
		conversation_id: string;
		model_call_id: string;
		text: string;
	},
): string | undefined {
	const call = tx.sqlite
		.prepare(`
			SELECT operation.operation_status, operation.outcome,
			       call.response_first_item_id, call.response_last_item_id
			FROM model_calls call
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			JOIN operations operation ON operation.operation_id=call.model_call_id
			WHERE call.model_call_id=? AND call.turn_id=?
			  AND turn_row.conversation_id=?
		`)
		.get(input.model_call_id, input.turn_id, input.conversation_id) as
		| {
				operation_status: string;
				outcome: string | null;
				response_first_item_id: string | null;
				response_last_item_id: string | null;
		  }
		| undefined;
	if (
		!call ||
		!["finished", "crashed"].includes(call.operation_status) ||
		Boolean(call.response_first_item_id) !== Boolean(call.response_last_item_id)
	) {
		throw new Error("Captain assistant ModelCall authority is invalid.");
	}
	if (!call.response_first_item_id) {
		if (call.outcome === "success") {
			throw new Error("Successful Captain ModelCall has no assistant response.");
		}
		return undefined;
	}
	if (call.operation_status !== "finished" || call.outcome !== "success") {
		throw new Error("Captain assistant response requires a successful ModelCall.");
	}
	const items = tx.sqlite
		.prepare(`
			SELECT item.item_id, item.text_body
			FROM model_calls call
			JOIN conversation_items first_item
			  ON first_item.item_id=call.response_first_item_id
			JOIN conversation_items last_item
			  ON last_item.item_id=call.response_last_item_id
			JOIN conversation_items item
			  ON item.conversation_id=?
			 AND item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
			LEFT JOIN events published ON published.subject_kind='conversation_item'
			 AND published.subject_id=item.item_id AND published.event_type='conversation_item.published'
			WHERE call.model_call_id=? AND item.item_kind='assistant_output'
			  AND item.producer_turn_id=?
			  AND COALESCE(json_extract(published.payload_json, '$.phase'), '') != 'commentary'
			ORDER BY item.item_ordinal
		`)
		.all(input.conversation_id, input.model_call_id, input.turn_id) as Array<{
		item_id: string;
		text_body: string | null;
	}>;
	if (
		items.length === 0 ||
		!assistantTextMatchesItems(items.map((item) => item.text_body ?? "").join(""), input.text)
	) {
		throw new Error("Captain assistant response Item is not exact.");
	}
	return items.at(-1)?.item_id;
}

export function terminalizeTurnInTx(
	tx: StorageTransaction,
	input: TerminalizeTurnInput,
): void {
	if (input.status === "failed") {
		const owner = tx.sqlite
			.prepare("SELECT node_run_id FROM turns WHERE turn_id=?")
			.get(input.turn_id) as { node_run_id: string | null } | null;
		if (
			owner?.node_run_id &&
			readBoundNodeKindInTx(tx, owner.node_run_id) === "AINode"
		) {
			throw new Error(
				`recoverable_ainode_failure_requires_atomic_owner: ${input.turn_id}`,
			);
		}
	}
	assertTurnClosureSettledInTx(tx, input.turn_id);
	terminalizeSettledTurnInTx(tx, input);
}

/**
 * Narrow Graph owner primitive for an AINode candidate rejected by its
 * OutputGuard. This primitive ends the guard Turn as failed; the Graph owner
 * terminalizes the matching NodeRun in the same transaction.
 */
export function terminalizeAINodeGuardTurnInTx(
	tx: StorageTransaction,
	input: { turn_id: string; terminal_at?: string },
): void {
	const owner = tx.sqlite
		.prepare("SELECT node_run_id FROM turns WHERE turn_id=?")
		.get(input.turn_id) as { node_run_id: string | null } | undefined;
	if (
		!owner?.node_run_id ||
		readBoundNodeKindInTx(tx, owner.node_run_id) !== "AINode"
	) {
		throw new Error(`ainode_guard_turn_owner_invalid: ${input.turn_id}`);
	}
	assertTurnClosureSettledInTx(tx, input.turn_id);
	terminalizeSettledTurnInTx(tx, {
		turn_id: input.turn_id,
		status: "failed",
		terminal_at: input.terminal_at,
	});
}

export function interruptSettledTurnForRecovery(
	db: SessionDbHandle,
	input: { turn_id: string; terminal_at?: string },
): { retryable_event_seq: number } {
	return db.transaction((tx) => interruptSettledTurnForRecoveryInTx(tx, input));
}

export function interruptSettledTurnForRecoveryInTx(
	tx: StorageTransaction,
	input: { turn_id: string; terminal_at?: string },
): { retryable_event_seq: number } {
	assertNamedAgentTurnExactRetryBoundaryInTx(tx, input.turn_id);
	const at = input.terminal_at ?? nowIso();
	terminalizeSettledTurnInTx(tx, {
		turn_id: input.turn_id,
		status: "interrupted",
		terminal_at: at,
	});
	const retryable = insertEventInTx(tx, {
		event_type: "turn.interrupted_retryable",
		subject_kind: "turn",
		subject_id: input.turn_id,
		occurred_at: at,
		payload: {},
	}).event_seq;
	return { retryable_event_seq: retryable };
}

function terminalizeSettledTurnInTx(
	tx: StorageTransaction,
	input: TerminalizeTurnInput,
): void {
	const payload = turnTerminalPayloadSchema.parse({
		status: input.status,
		...(input.diagnostics === undefined ? {} : { diagnostics: input.diagnostics }),
	});
	const at = input.terminal_at ?? nowIso();
	const settled = tx.sqlite
		.prepare(`
			UPDATE turns SET status=?, terminal_at=MAX(?,created_at,COALESCE(started_at,created_at))
			WHERE turn_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')
			RETURNING terminal_at, parent_turn_id
		`)
		.get(input.status, at, input.turn_id) as { terminal_at: string; parent_turn_id: string | null } | undefined;
	if (!settled) throw new Error(`turn_terminal_fenced: ${input.turn_id}`);
	insertEventInTx(tx, {
		event_type: "turn.terminal",
		subject_kind: "turn",
		subject_id: input.turn_id,
		occurred_at: settled.terminal_at,
		payload,
	});
	if (settled.parent_turn_id) {
		recomposeExecutionDependenciesInTx(
			tx,
			{ turn_id: settled.parent_turn_id },
			settled.terminal_at,
		);
	}
}

export function assertTurnExecutionWritable(
	tx: StorageReader,
	turnId: string,
	code: string,
): void {
	const writable = tx.sqlite
		.prepare(`
			SELECT 1 FROM turns t
			LEFT JOIN node_runs n ON n.node_run_id=t.node_run_id
			LEFT JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
			WHERE t.turn_id=?
			  AND t.status NOT IN ('completed','failed','cancelled','interrupted')
			  AND (n.node_run_id IS NULL OR (
			    n.status NOT IN ('succeeded','failed','cancelled','interrupted')
			    AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  ))
		`)
		.get(turnId);
	if (!writable) throw new Error(`${code}: ${turnId}`);
}
