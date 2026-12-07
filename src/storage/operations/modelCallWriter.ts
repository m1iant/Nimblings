import {
	assertTurnInterruptStartAllowedInTx,
} from "../conversations/turnInterruptState";
import {
	type JsonValue,
} from "../../core";
import { insertEventInTx } from "../eventInsert";
import type { SessionDbHandle, StorageTransaction } from "../types";
import { newStorageId, nowIso, stableJson } from "../utils";
import {
	assertTurnExecutionWritable,
} from "../conversations/turnWriter";
import {
	insertOperationParent,
	terminalizeOperation,
} from "./operationWriter";
import {
	appendAcceptedItemInTx,
} from "../conversations/conversationItemWriter";
import type { ModelInputSample } from "./modelInputSampling";

export type StartModelCallInput = {
	model_call_id?: string;
	turn_id: string;
	provider_id: string;
	model_id: string;
	created_at?: string;
	model_input_sample?: ModelInputSample;
};

export function startModelCall(
	db: SessionDbHandle,
	input: StartModelCallInput,
): { model_call_id: string; call_ordinal: number } {
	return db.transaction((tx) => startModelCallInTx(tx, input));
}

export function startModelCallInTx(
	tx: StorageTransaction,
	input: StartModelCallInput,
): { model_call_id: string; call_ordinal: number } {
	const id = input.model_call_id ?? newStorageId("model");
	const at = input.created_at ?? nowIso();
	assertTurnInterruptStartAllowedInTx(tx, input.turn_id);
	assertTurnExecutionWritable(tx, input.turn_id, "model_call_admission_fenced");
	const unreplayablePrior = tx.sqlite
		.prepare(`
			SELECT call.model_call_id
			FROM model_calls call
			JOIN operations operation
			  ON operation.operation_id=call.model_call_id
			WHERE call.turn_id=? AND (
			  operation.operation_status IN ('starting','running')
			  OR operation.outcome='unknown'
			)
			ORDER BY call.call_ordinal DESC
			LIMIT 1
		`)
		.get(input.turn_id) as { model_call_id: string } | undefined;
	if (unreplayablePrior) {
		throw new Error(
			`model_call_admission_unreplayable_prior: ${input.turn_id}/${unreplayablePrior.model_call_id}`,
		);
	}
	const next = tx.sqlite
		.prepare(`
			SELECT COALESCE(MAX(call_ordinal), 0) + 1 AS call_ordinal
			FROM model_calls WHERE turn_id = ?
		`)
		.get(input.turn_id) as { call_ordinal: number };
	// Child-first plus deferred FK is the exact Operation admission protocol.
	tx.sqlite
		.prepare(`
			INSERT INTO model_calls (
			  model_call_id, turn_id, call_ordinal, provider_id, model_id
			) VALUES (?, ?, ?, ?, ?)
		`)
		.run(
			id,
			input.turn_id,
			next.call_ordinal,
			input.provider_id,
			input.model_id,
		);
	insertOperationParent(tx, id, "model", at);
	insertEventInTx(tx, {
		event_type: "operation.starting",
		operation_id: id,
		occurred_at: at,
		payload: input.model_input_sample ? { model_input_sample: input.model_input_sample } : {},
	});
	return { model_call_id: id, call_ordinal: next.call_ordinal };
}

export type CompleteModelCallInput = {
	model_call_id: string;
	responses?: Array<{
		item_id?: string;
		item_kind: "assistant_output" | "tool_call" | "system";
		text_body?: string;
		json_body?: JsonValue;
		message_phase?: "commentary" | "final_answer";
		refusal?: boolean;
	}>;
	usage?: JsonValue;
	stop_reason?: string;
	error?: JsonValue;
	outcome?: "success" | "failure" | "cancelled" | "interrupted" | "unknown";
	operation_status?: "finished" | "crashed";
	terminal_at?: string;
};

export function completeModelCall(
	db: SessionDbHandle,
	input: CompleteModelCallInput,
): { item_ids: string[] } {
	return db.transaction((tx) => completeModelCallInTx(tx, input));
}

export function completeModelCallInTx(
	tx: StorageTransaction,
	input: CompleteModelCallInput,
): { item_ids: string[] } {
	const call = tx.sqlite
		.prepare(`
			SELECT call.turn_id, turn_row.conversation_id
			FROM model_calls call JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			LEFT JOIN node_runs node_row ON node_row.node_run_id=turn_row.node_run_id
			LEFT JOIN flow_runs flow_row ON flow_row.flow_run_id=node_row.flow_run_id
			JOIN operations op ON op.operation_id=call.model_call_id
			WHERE call.model_call_id=? AND op.operation_status NOT IN ('finished','crashed')
			  AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
			  AND (node_row.node_run_id IS NULL OR (
			    node_row.status NOT IN ('succeeded','failed','cancelled','interrupted')
			    AND flow_row.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  ))
		`)
		.get(input.model_call_id) as {
		turn_id: string;
		conversation_id: string;
	} | null;
	if (!call) throw new Error(`model_completion_fenced: ${input.model_call_id}`);
	const outcome =
		input.outcome ?? (input.error === undefined ? "success" : "failure");
	const at = input.terminal_at ?? nowIso();
	const items: string[] = [];
	if (outcome === "success") {
		if (!input.responses || input.responses.length === 0)
			throw new Error(
				"Successful ModelCall requires a nonempty response range.",
			);
		for (const response of input.responses) {
			const item = appendAcceptedItemInTx(tx, {
				item_id: response.item_id,
				conversation_id: call.conversation_id,
				item_kind: response.item_kind,
				text_body: response.text_body,
				json_body: response.json_body,
				message_phase: response.message_phase,
				refusal: response.refusal,
				producer_turn_id: call.turn_id,
				created_at: at,
			});
			items.push(item.item_id);
		}
	} else if (input.responses?.length) {
		throw new Error("Non-success ModelCall cannot publish a response range.");
	}
	tx.sqlite
		.prepare(`
			UPDATE model_calls SET response_first_item_id=?, response_last_item_id=?,
			  usage_json=?, stop_reason=?, error_json=? WHERE model_call_id=?
		`)
		.run(
			items[0] ?? null,
			items.at(-1) ?? null,
			input.usage === undefined ? null : stableJson(input.usage),
			input.stop_reason ?? null,
			outcome === "success"
				? null
				: stableJson(input.error ?? { code: outcome }),
			input.model_call_id,
		);
	terminalizeOperation(
		tx,
		input.model_call_id,
		outcome,
		at,
		input.operation_status ?? (outcome === "unknown" ? "crashed" : "finished"),
	);
	return { item_ids: items };
}
