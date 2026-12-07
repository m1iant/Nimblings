import {
	type HostedSearchActivity,
	hostedSearchActivitySchema,
	mergeHostedSearchActivity,
	normalizeHostedSearchActivity,
} from "../../core";
import { parseEventDraft } from "../eventWriter";
import { readOperationStateAtEventSync } from "../repositoryReaders/conversationHistoryAtEvent";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";

export type TurnHostedSearchRow = {
	turn_id: string;
	model_call_id: string;
	model_call_ordinal: number;
	response_first_item_ordinal?: number;
	next_response_first_item_ordinal?: number;
	first_event_seq: number;
	latest_event_seq: number;
	activity: HostedSearchActivity;
	model_status: "starting" | "running" | "finished" | "crashed";
	model_outcome?:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted"
		| "unknown";
};

/** Hosted activity is a ModelCall fact, never a local ToolInvocation or input item. */
export function recordModelHostedSearchActivityInTx(
	tx: StorageTransaction,
	input: { model_call_id: string; activity: unknown; occurred_at?: string },
): number | undefined {
	const incoming = normalizeHostedSearchActivity(input.activity);
	if (!incoming) return undefined;
	const owner = tx.sqlite
		.prepare(`
		SELECT call.model_call_id FROM model_calls call
		JOIN operations operation ON operation.operation_id=call.model_call_id
		JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
		LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		WHERE call.model_call_id=?
		  AND operation.operation_status NOT IN ('finished', 'crashed')
		  AND turn_row.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
		  AND (node.node_run_id IS NULL OR (
		    node.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
		    AND flow.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
		  ))
	`)
		.get(input.model_call_id);
	if (!owner) return undefined;
	const previous = readModelHostedToolCallsSync(tx, input.model_call_id).find(
		(activity) =>
			activity.provider_tool_call_id === incoming.provider_tool_call_id,
	);
	const activity = mergeHostedSearchActivity(previous, incoming);
	if (previous && stableJson(previous) === stableJson(activity))
		return undefined;
	const event = parseEventDraft({
		event_type: "model_call.hosted_activity",
		operation_id: input.model_call_id,
		occurred_at: input.occurred_at,
		payload: { activity },
	});
	const result = tx.sqlite
		.prepare(`
		INSERT INTO events(event_type, occurred_at, operation_id, payload_json)
		VALUES (?, ?, ?, ?)
	`)
		.run(
			event.event_type,
			event.occurred_at,
			event.operation_id,
			stableJson(event.payload),
		);
	return Number(result.lastInsertRowid);
}

export function readModelHostedToolCallsSync(
	tx: StorageReader,
	modelCallId: string,
	throughEventSeq?: number,
): HostedSearchActivity[] {
	assertEventBoundary(throughEventSeq);
	const rows = tx.sqlite
		.prepare(`
		SELECT event_seq, payload_json FROM events
		WHERE operation_id=? AND event_type='model_call.hosted_activity'
		  ${throughEventSeq === undefined ? "" : "AND event_seq<=?"}
		ORDER BY event_seq
	`)
		.all(
			modelCallId,
			...(throughEventSeq === undefined ? [] : [throughEventSeq]),
		) as ActivityEventRow[];
	return [...latestActivities(rows).values()].map((row) => row.activity);
}

/** Exact page Turn membership; no child Actor or sibling node aggregation. */
export function readTurnHostedSearchesSync(
	tx: StorageReader,
	turnIds: readonly string[],
	throughEventSeq?: number,
): TurnHostedSearchRow[] {
	assertEventBoundary(throughEventSeq);
	if (turnIds.length === 0) return [];
	const rows = tx.sqlite
		.prepare(`
		SELECT call.turn_id, call.model_call_id, call.call_ordinal AS model_call_ordinal,
		       first_item.item_ordinal AS response_first_item_ordinal,
		       (SELECT next_item.item_ordinal FROM model_calls next_call
		        JOIN conversation_items next_item ON next_item.item_id=next_call.response_first_item_id
		        WHERE next_call.turn_id=call.turn_id AND next_call.call_ordinal>call.call_ordinal
		        ${
							throughEventSeq === undefined
								? ""
								: `AND EXISTS (
		          SELECT 1 FROM events published WHERE published.subject_kind='conversation_item'
		            AND published.subject_id=next_item.item_id
		            AND published.event_type='conversation_item.published' AND published.event_seq<=?
		        )`
						}
		        ORDER BY next_call.call_ordinal LIMIT 1) AS next_response_first_item_ordinal,
		       operation.operation_status AS model_status, operation.outcome AS model_outcome,
		       event.event_seq, event.payload_json
		FROM model_calls call
		JOIN operations operation ON operation.operation_id=call.model_call_id
		JOIN events event ON event.operation_id=call.model_call_id
		LEFT JOIN conversation_items first_item ON first_item.item_id=call.response_first_item_id
		  ${
				throughEventSeq === undefined
					? ""
					: `AND EXISTS (
		    SELECT 1 FROM events published WHERE published.subject_kind='conversation_item'
		      AND published.subject_id=first_item.item_id
		      AND published.event_type='conversation_item.published' AND published.event_seq<=?
		  )`
			}
		WHERE call.turn_id IN (${turnIds.map(() => "?").join(",")})
		  AND event.event_type='model_call.hosted_activity'
		  ${throughEventSeq === undefined ? "" : "AND event.event_seq<=?"}
		ORDER BY event.event_seq
	`)
		.all(
			...(throughEventSeq === undefined
				? []
				: [throughEventSeq, throughEventSeq]),
			...turnIds,
			...(throughEventSeq === undefined ? [] : [throughEventSeq]),
		) as TurnActivityEventRow[];
	const calls = new Map<string, TurnActivityEventRow[]>();
	for (const row of rows) {
		const events = calls.get(row.model_call_id) ?? [];
		events.push(row);
		calls.set(row.model_call_id, events);
	}
	const searches: TurnHostedSearchRow[] = [];
	for (const [modelCallId, events] of calls) {
		const row = events[0];
		if (!row) continue;
		const historical =
			throughEventSeq === undefined
				? undefined
				: readOperationStateAtEventSync(tx, modelCallId, throughEventSeq);
		if (historical === null) continue;
		const outcome =
			historical === undefined ? row.model_outcome : historical.outcome;
		for (const activity of latestActivities(events).values()) {
			searches.push({
				turn_id: row.turn_id,
				model_call_id: modelCallId,
				model_call_ordinal: row.model_call_ordinal,
				...(row.response_first_item_ordinal === null
					? {}
					: { response_first_item_ordinal: row.response_first_item_ordinal }),
				...(row.next_response_first_item_ordinal === null
					? {}
					: {
							next_response_first_item_ordinal:
								row.next_response_first_item_ordinal,
						}),
				...activity,
				model_status: historical?.operation_status ?? row.model_status,
				...(outcome ? { model_outcome: outcome } : {}),
			});
		}
	}
	return searches.sort(
		(left, right) => left.first_event_seq - right.first_event_seq,
	);
}

type ActivityEventRow = { event_seq: number; payload_json: string };
type TurnActivityEventRow = ActivityEventRow & {
	turn_id: string;
	model_call_id: string;
	model_call_ordinal: number;
	response_first_item_ordinal: number | null;
	next_response_first_item_ordinal: number | null;
	model_status: TurnHostedSearchRow["model_status"];
	model_outcome: TurnHostedSearchRow["model_outcome"] | null;
};

function latestActivities(
	rows: ActivityEventRow[],
): Map<
	string,
	Pick<TurnHostedSearchRow, "activity" | "first_event_seq" | "latest_event_seq">
> {
	const activities = new Map<
		string,
		Pick<
			TurnHostedSearchRow,
			"activity" | "first_event_seq" | "latest_event_seq"
		>
	>();
	for (const row of rows) {
		const activity = hostedSearchActivitySchema.parse(
			JSON.parse(row.payload_json).activity,
		);
		const previous = activities.get(activity.provider_tool_call_id);
		activities.set(activity.provider_tool_call_id, {
			activity,
			first_event_seq: previous?.first_event_seq ?? row.event_seq,
			latest_event_seq: row.event_seq,
		});
	}
	return activities;
}

function assertEventBoundary(throughEventSeq: number | undefined): void {
	if (
		throughEventSeq !== undefined &&
		(!Number.isSafeInteger(throughEventSeq) || throughEventSeq < 0)
	) {
		throw new Error(
			"Hosted search Event boundary must be a nonnegative safe integer.",
		);
	}
}
