import {
	getTurnSteerSelection,
	TurnSteerSelectionStaleError,
} from "../../core";
import type { ModelRequest } from "../../modelContext";
import { assertReusableInputAllowedInTx } from "../commands/conversationAttachmentPolicy";
import { appendSteerEventInTx } from "./turnSteerFactOwner";
import { readTurnSteerSync } from "./turnSteerState";
import type { StorageTransaction } from "../types";
import { stableJson } from "../utils";

/** Called only within the actual ModelCall start owner transaction. */
export function applyTurnSteerSelectionInTx(
	tx: StorageTransaction,
	modelCallId: string,
	request: ModelRequest,
	at: string,
): void {
	// Internal summaries never consume user guidance, including frozen retries.
	if (modelCallId.includes("_context_compaction") || request.input.some(item => item.provenance?.ref === "context-compaction-request")) return;
	const selection = getTurnSteerSelection(request);
	const turnId = request.provenance.turn_id;
	if (!selection) {
		// A request cannot consume an admitted-but-unapplied input without selecting it.
		for (const item of request.input) {
			if (!item.provenance?.ref) continue;
			const command = tx.sqlite
				.prepare(
					"SELECT command_id FROM commands WHERE command_type='turn.steer' AND input_item_id=? AND status='queued'",
				)
				.get(item.provenance.ref);
			if (command) throw new TurnSteerSelectionStaleError(turnId ?? "");
		}
		return;
	}
	const stale: () => never = () => {
		throw new TurnSteerSelectionStaleError(selection.turn_id);
	};
	if (turnId !== selection.turn_id) stale();
	const rows = selection.command_ids.map((id) => readTurnSteerSync(tx, id));
	let previousSeq = -1;
	let previousOrdinal = -1;
	for (const row of rows) {
		if (
			!row ||
			row.target_turn_id !== turnId ||
			row.accepted_event_seq <= previousSeq
		)
			stale();
		previousSeq = row.accepted_event_seq;
		const ordinals = request.input.flatMap((item, ordinal) =>
			item.provenance?.ref === row.input_item_id ? [ordinal] : [],
		);
		if (ordinals.length !== 1 || (ordinals[0] ?? -1) <= previousOrdinal)
			stale();
		const ordinal = ordinals[0] as number;
		previousOrdinal = ordinal;
		const item = request.input[ordinal];
		if (
			!item ||
			item.role_hint !== "user" ||
			item.text !== row.text ||
			stableJson(item.content ?? null) !== stableJson(row.parts)
		)
			stale();
		if (row.status === "applied" && selection.retry_of_model_call_id) {
			const previous = tx.sqlite
				.prepare(`SELECT o.outcome,o.operation_status,m.call_ordinal,started.event_seq FROM model_calls m JOIN operations o ON o.operation_id=m.model_call_id
			 JOIN events started ON started.operation_id=o.operation_id AND started.event_type='operation.starting' WHERE m.model_call_id=? AND m.turn_id=?`)
				.get(selection.retry_of_model_call_id, turnId) as
				| {
						outcome: string;
						operation_status: string;
						call_ordinal: number;
						event_seq: number;
				  }
				| undefined;
			if (
				!previous ||
				previous.operation_status !== "finished" ||
				previous.outcome !== "failure" ||
				!row.application ||
				(selection.retry_of_model_call_id !== row.application.model_call_id &&
					previous.event_seq < row.application.event_seq) ||
				tx.sqlite
					.prepare(
						"SELECT 1 FROM model_calls WHERE turn_id=? AND call_ordinal>? AND model_call_id<>?",
					)
					.get(turnId, previous.call_ordinal, modelCallId)
			)
				stale();
			continue;
		}
		if (row.status !== "pending" || selection.retry_of_model_call_id) stale();
		assertReusableInputAllowedInTx(tx, row.command.target_conversation_id!, row.input_item_id);
		const changed = tx.sqlite
			.prepare(
				"UPDATE commands SET status='applied',updated_at=?,terminal_at=? WHERE command_id=? AND status='queued'",
			)
			.run(at, at, row.command.command_id);
		if (changed.changes !== 1) stale();
		const applied = appendSteerEventInTx(tx, {
			event_type: "command.applied",
			subject_kind: "command",
			subject_id: row.command.command_id,
			occurred_at: at,
			payload: { command_type: "turn.steer" },
		});
		appendSteerEventInTx(tx, {
			event_type: "steer.applied",
			subject_kind: "command",
			subject_id: row.command.command_id,
			occurred_at: at,
			caused_by_event_seq: applied,
			payload: { model_call_id: modelCallId, model_input_ordinal: ordinal },
		});
	}
}
