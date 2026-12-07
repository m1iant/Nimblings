import {
	flowRunAttemptLinkPayloadSchema,
	type FlowRunAttemptLink,
	type FlowRunAttemptLinkPayload,
} from "../../core";
import { parseEventDraft } from "../eventWriter";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";
import { readInheritedNodeRunFactsSync } from "./flowContinuationSource";

export type { FlowRunAttemptLink } from "../../core";

/** Ids of node attempts that still owe one Guard recheck (one future NodeRun
 * each), including those parked behind another active repair. */
export function readOutstandingGuardRecheckIdsSync(
	tx: StorageReader,
	flowRunId: string,
): Set<string> {
	const links = readFlowRunAttemptLinksSync(tx, flowRunId);
	const consumed = new Set(
		links
			.filter((link) => link.kind === "guard_recheck")
			.map((link) => link.previous_node_run_id),
	);
	return new Set(
		links
			.filter(
				(link) =>
					link.triggering_node_run_id &&
					!consumed.has(link.triggering_node_run_id),
			)
			.map((link) => link.triggering_node_run_id!),
	);
}

/** A relationship written atomically with the fresh attempt, including pending Resume. */
export function linkFlowRunAttemptInTx(
	tx: StorageTransaction,
	input: FlowRunAttemptLink & { created_at: string },
): number {
	const { node_run_id: nodeRunId, cause_event_seq: causeEventSeq, created_at: createdAt, ...payload } = input;
	assertAttemptPredecessor(tx, nodeRunId, payload.previous_node_run_id);
	const event = parseEventDraft({
		event_type: "node_run.attempt_linked",
		subject_kind: "node_run",
		subject_id: nodeRunId,
		caused_by_event_seq: causeEventSeq,
		occurred_at: createdAt,
		payload,
	});
	const result = tx.sqlite
		.prepare(`
		INSERT INTO events(event_type, occurred_at, subject_kind, subject_id, caused_by_event_seq, payload_json)
		VALUES (?, ?, ?, ?, ?, ?)
	`)
		.run(
			event.event_type,
			event.occurred_at,
			event.subject_kind,
			event.subject_id,
			event.caused_by_event_seq,
			stableJson(event.payload),
		);
	return Number(result.lastInsertRowid);
}

/** Explicit attempt links, plus Guard-repair links inferred from a same-node,
 * same-Conversation parent Turn. */
export function readFlowRunAttemptLinksSync(
	tx: StorageReader,
	flowRunId: string,
): FlowRunAttemptLink[] {
	const links = new Map<string, FlowRunAttemptLink>();
	const explicit = tx.sqlite
		.prepare(`
		SELECT event.subject_id AS node_run_id, event.caused_by_event_seq, event.payload_json
		FROM events event JOIN node_runs node ON node.node_run_id=event.subject_id
		WHERE node.flow_run_id=? AND event.subject_kind='node_run' AND event.event_type='node_run.attempt_linked'
		ORDER BY event.event_seq
	`)
		.all(flowRunId) as Array<{
		node_run_id: string;
		caused_by_event_seq: number;
		payload_json: string;
	}>;
	for (const row of explicit) {
		const payload = flowRunAttemptLinkPayloadSchema.parse(
			JSON.parse(row.payload_json),
		);
		assertAttemptPredecessor(tx, row.node_run_id, payload.previous_node_run_id);
		links.set(row.node_run_id, {
			...payload,
			node_run_id: row.node_run_id,
			cause_event_seq: row.caused_by_event_seq,
		});
	}
	// The supported Graph writer using a same-node, same-Conversation parent Turn
	// is the Guard-repair writer. Spawned Turns belong to another node/lane.
	const repairs = tx.sqlite
		.prepare(`
		SELECT fresh.node_run_id, previous.node_run_id AS previous_node_run_id,
		 parent.ready_event_seq AS cause_event_seq
		FROM turns turn JOIN turns parent ON parent.turn_id=turn.parent_turn_id
		JOIN node_runs fresh ON fresh.node_run_id=turn.node_run_id
		JOIN node_runs previous ON previous.node_run_id=parent.node_run_id
		JOIN conversation_items input ON input.item_id=turn.input_item_id
		WHERE fresh.flow_run_id=? AND previous.flow_run_id=fresh.flow_run_id
		 AND previous.graph_node_id=fresh.graph_node_id AND previous.attempt+1=fresh.attempt
		 AND turn.conversation_id=parent.conversation_id AND input.item_kind='system'
		 AND parent.status IN ('completed','failed')
		 AND NOT EXISTS (SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=turn.turn_id)
	`)
		.all(flowRunId) as Array<{
		node_run_id: string;
		previous_node_run_id: string;
		cause_event_seq: number;
	}>;
	for (const row of repairs)
		if (!links.has(row.node_run_id))
			links.set(row.node_run_id, { ...row, kind: "guard_repair" });
	return [...links.values()];
}

export function readAttemptAncestorIds(
	links: readonly FlowRunAttemptLink[],
	nodeRunId: string,
): string[] {
	const parents = new Map(
		links.map((link) => [link.node_run_id, link.previous_node_run_id]),
	);
	const ancestors: string[] = [];
	const seen = new Set<string>();
	let current: string | undefined = nodeRunId;
	while (current) {
		if (seen.has(current) || seen.size > links.length)
			throw new Error(`attempt_lineage_cycle: ${nodeRunId}`);
		seen.add(current);
		ancestors.push(current);
		current = parents.get(current);
	}
	return ancestors;
}

function assertAttemptPredecessor(
	tx: StorageReader,
	nodeRunId: string,
	previousNodeRunId: string,
): void {
	// The previous attempt is in the same Run, or is the attempt a continued Run inherited.
	const fresh = tx.sqlite.prepare("SELECT flow_run_id FROM node_runs WHERE node_run_id=?").get(nodeRunId) as
		| { flow_run_id: string }
		| undefined;
	const inherited = JSON.stringify(
		fresh ? readInheritedNodeRunFactsSync(tx, fresh.flow_run_id).map((run) => run.node_run_id) : [],
	);
	const pair = tx.sqlite
		.prepare(`
		SELECT 1 FROM node_runs fresh JOIN node_runs previous ON previous.node_run_id=?
		WHERE fresh.node_run_id=?
		 AND (previous.flow_run_id=fresh.flow_run_id OR previous.node_run_id IN (SELECT value FROM json_each(?)))
		 AND previous.graph_node_id=fresh.graph_node_id AND previous.attempt+1=fresh.attempt
	`)
		.get(previousNodeRunId, nodeRunId, inherited);
	if (!pair)
		throw new Error(
			`attempt_lineage_owner_mismatch: ${nodeRunId}/${previousNodeRunId}`,
		);
}

export function readExplicitAttemptLinkSync(
	tx: StorageReader,
	nodeRunId: string,
): FlowRunAttemptLink | undefined {
	const row = tx.sqlite
		.prepare(`SELECT caused_by_event_seq, payload_json FROM events
		WHERE event_type='node_run.attempt_linked' AND subject_kind='node_run' AND subject_id=?
	`)
		.get(nodeRunId) as
		| { caused_by_event_seq: number; payload_json: string }
		| undefined;
	if (!row) return undefined;
	const payload: FlowRunAttemptLinkPayload = flowRunAttemptLinkPayloadSchema.parse(
		JSON.parse(row.payload_json),
	);
	return {
		...payload,
		node_run_id: nodeRunId,
		cause_event_seq: row.caused_by_event_seq,
	};
}
