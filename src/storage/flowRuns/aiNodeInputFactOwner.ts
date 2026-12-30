import { resultArtifactId } from "./nodeArtifacts";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import type { JsonValue } from "../../core";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";
import { readInheritedNodeRunFactsSync } from "./flowContinuationSource";

export type AINodeInputReference = {
	source_node_id: string;
	edge_id: string;
	input_name?: string;
	node_result_id: string;
};

type InputMarker = {
	context_kind: "aiNodeInputs";
	node_run_id: string;
	inputs: AINodeInputReference[];
};

export type AINodeHistoricalInput = AINodeInputReference & {
	value_kind: "text" | "json" | "artifact";
	value: JsonValue;
};

/** Capture actual runtime bindings, never a second copy of their value bodies. */
export function captureAINodeInputReferences(
	db: SessionDbHandle,
	input: {
		turn_id: string;
		node_run_id: string;
		inputs: AINodeInputReference[];
		created_at: string;
	},
): void {
	db.transaction((tx) => {
		const turn = tx.sqlite
			.prepare(`
			SELECT conversation_id FROM turns
			WHERE turn_id=? AND node_run_id=? AND status='running'
		`)
			.get(input.turn_id, input.node_run_id) as
			| { conversation_id: string }
			| undefined;
		if (!turn)
			throw new Error(`ai_node_input_owner_not_running: ${input.turn_id}`);
		const marker: InputMarker = {
			context_kind: "aiNodeInputs",
			node_run_id: input.node_run_id,
			inputs: input.inputs,
		};
		const prior = readMarker(tx, input.turn_id);
		if (prior) {
			if (stableJson(prior.marker) !== stableJson(marker)) {
				throw new Error(`ai_node_input_bindings_conflict: ${input.turn_id}`);
			}
			return;
		}
		for (const reference of input.inputs)
			readReferencedResult(tx, input.node_run_id, reference);
		appendAcceptedItemInTx(tx, {
			conversation_id: turn.conversation_id,
			item_kind: "system",
			producer_turn_id: input.turn_id,
			json_body: marker,
			created_at: input.created_at,
		});
	});
}

/** Only inputs followed by an actual ModelCall were supplied to this task. */
export function readAINodeHistoricalInputs(
	db: StorageReader,
	turnId: string,
): AINodeHistoricalInput[] {
	const prior = readMarker(db, turnId);
	if (!prior) return [];
	const called = db.sqlite
		.prepare(`
		SELECT 1 FROM model_calls call
		JOIN events started ON started.operation_id=call.model_call_id
		 AND started.event_type='operation.starting'
		JOIN events published ON published.subject_kind='conversation_item'
		 AND published.subject_id=? AND published.event_type='conversation_item.published'
		WHERE call.turn_id=? AND started.event_seq>published.event_seq LIMIT 1
	`)
		.get(prior.itemId, turnId);
	if (!called) return [];
	return prior.marker.inputs.map((reference) => {
		const result = readReferencedResult(
			db,
			prior.marker.node_run_id,
			reference,
		);
		return {
			...reference,
			value_kind: result.value_kind,
			value:
				result.value_kind === "text"
					? (result.text_body ?? "")
					: result.value_kind === "json"
						? (JSON.parse(result.json_body ?? "null") as JsonValue)
						: `[artifact:${resultArtifactId(db, reference.node_result_id)}]`,
		};
	});
}

export function isAINodeInputMarker(
	value: unknown,
): value is InputMarker {
	if (
		!record(value) ||
		value.context_kind !== "aiNodeInputs" ||
		typeof value.node_run_id !== "string" ||
		!Array.isArray(value.inputs) ||
		!exactKeys(value, ["context_kind", "node_run_id", "inputs"])
	)
		return false;
	return value.inputs.every(
		(item) =>
			record(item) &&
			typeof item.source_node_id === "string" &&
			typeof item.edge_id === "string" &&
			typeof item.node_result_id === "string" &&
			(item.input_name === undefined || typeof item.input_name === "string") &&
			exactKeys(item, [
				"source_node_id",
				"edge_id",
				"input_name",
				"node_result_id",
			]),
	);
}

function readMarker(
	db: StorageReader,
	turnId: string,
): { itemId: string; marker: InputMarker } | undefined {
	const row = db.sqlite
		.prepare(`
		SELECT item.item_id,item.json_body,turn.node_run_id FROM conversation_items item
		JOIN turns turn ON turn.turn_id=item.producer_turn_id
		 AND turn.conversation_id=item.conversation_id
		WHERE item.producer_turn_id=? AND item.item_kind='system'
		 AND json_extract(item.json_body,'$.context_kind')='aiNodeInputs'
		ORDER BY item.item_ordinal LIMIT 1
	`)
		.get(turnId) as
		| { item_id: string; json_body: string; node_run_id: string }
		| undefined;
	if (!row) return undefined;
	const marker: unknown = JSON.parse(row.json_body);
	if (
		!isAINodeInputMarker(marker) ||
		marker.node_run_id !== row.node_run_id
	) {
		throw new Error(`ai_node_input_marker_invalid: ${turnId}`);
	}
	return { itemId: row.item_id, marker };
}

function readReferencedResult(
	db: StorageReader,
	nodeRunId: string,
	reference: AINodeInputReference,
) {
	// The producer ran in this Run, or is an attempt a continued Run inherited. A Decision hands on the
	// result it received, so the edge's source may be a Decision whose record names this result.
	const target = db.sqlite.prepare("SELECT flow_run_id FROM node_runs WHERE node_run_id=?").get(nodeRunId) as
		| { flow_run_id: string }
		| undefined;
	const inherited = JSON.stringify(
		target ? readInheritedNodeRunFactsSync(db, target.flow_run_id).map((run) => run.node_run_id) : [],
	);
	const result = db.sqlite
		.prepare(`
		SELECT result.value_kind,result.text_body,result.json_body FROM node_results result
		JOIN node_runs source ON source.node_run_id=result.node_run_id
		JOIN node_runs target ON target.node_run_id=?1
		  AND (target.flow_run_id=source.flow_run_id OR source.node_run_id IN (SELECT value FROM json_each(?2)))
		WHERE result.node_result_id=?3 AND source.status='succeeded' AND (source.graph_node_id=?4 OR EXISTS (
		  SELECT 1 FROM node_results decision JOIN node_runs visit ON visit.node_run_id=decision.node_run_id
		  WHERE visit.graph_node_id=?4 AND visit.status='succeeded' AND decision.value_kind='json'
		    AND json_extract(decision.json_body,'$.handoff_result_id')=result.node_result_id
		    AND (visit.flow_run_id=target.flow_run_id OR visit.node_run_id IN (SELECT value FROM json_each(?2)))))
	`)
		.get(nodeRunId, inherited, reference.node_result_id, reference.source_node_id) as
		| {
				value_kind: "text" | "json" | "artifact";
				text_body: string | null;
				json_body: string | null;
		  }
		| undefined;
	if (!result)
		throw new Error(
			`ai_node_input_result_owner_mismatch: ${nodeRunId}/${reference.node_result_id}`,
		);
	return result;
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
	return Object.keys(value).every((key) => keys.includes(key));
}
