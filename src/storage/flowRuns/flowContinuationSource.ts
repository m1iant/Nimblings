import type { StorageTransaction } from "../types";

/**
 * Where a continued FlowRun picks up: the ended parent Run and the attempt it
 * continues from. The continuation point is that attempt's ready Event; the
 * parent's attempts that succeeded before it are this Run's inherited history.
 */
export type FlowRunContinuationSource = {
	parent_flow_run_id: string;
	node_run_id: string;
	graph_node_id: string;
	attempt: number;
	cut_event_seq: number;
};

export function readFlowRunContinuationSourceSync(
	db: Pick<StorageTransaction, "sqlite">,
	flowRunId: string,
): FlowRunContinuationSource | undefined {
	const row = db.sqlite
		.prepare(`
			SELECT node.flow_run_id AS parent_flow_run_id, node.node_run_id,
			       node.graph_node_id, node.attempt, node.ready_event_seq AS cut_event_seq
			FROM flow_runs flow JOIN node_runs node
			  ON node.node_run_id=flow.continued_from_node_run_id
			WHERE flow.flow_run_id=?
		`)
		.get(flowRunId) as
		| (Omit<FlowRunContinuationSource, "cut_event_seq"> & { cut_event_seq: number | null })
		| undefined;
	if (!row || row.cut_event_seq === null) return undefined;
	return { ...row, cut_event_seq: row.cut_event_seq };
}

/**
 * Extra parent attempts inherited beyond `terminal_event_seq < cut_event_seq`,
 * such as completed, write-isolated parallel sibling branches frozen at Run start.
 */
export function readFlowRunInheritedExtraIdsSync(
	db: Pick<StorageTransaction, "sqlite">,
	flowRunId: string,
): ReadonlySet<string> {
	const row = db.sqlite
		.prepare(`
			SELECT json_extract(payload_json, '$.inherited_extra_node_run_ids') AS ids_json
			FROM events
			WHERE event_type='flow_run.running' AND subject_kind='flow_run' AND subject_id=?
			ORDER BY event_seq LIMIT 1
		`)
		.get(flowRunId) as { ids_json: string | null } | undefined;
	if (!row?.ids_json) return new Set();
	try {
		const parsed = JSON.parse(row.ids_json);
		if (!Array.isArray(parsed)) return new Set();
		return new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
	} catch {
		return new Set();
	}
}

/**
 * The highest attempt of a node that a continued Run inherited, so its own
 * attempts of that node are numbered after it (0 for an ordinary Run).
 */
export function readInheritedAttemptCeilingSync(
	db: Pick<StorageTransaction, "sqlite">,
	flowRunId: string,
	graphNodeId: string,
): number {
	let ceiling = 0;
	for (const run of readInheritedNodeRunFactsSync(db, flowRunId)) {
		if (run.graph_node_id === graphNodeId && run.attempt > ceiling) {
			ceiling = run.attempt;
		}
	}
	return ceiling;
}

/** One attempt as Run scheduling compares them, inherited or the Run's own. */
export type FlowRunNodeRunFact = {
	node_run_id: string;
	/** The Run that executed this attempt; an ancestor Run for an inherited attempt. */
	flow_run_id: string;
	graph_node_id: string;
	attempt: number;
	status: string;
	ready_event_seq: number | null;
	terminal_event_seq: number | null;
	value_kind: string | null;
	json_body: string | null;
};

/** A Run's own attempts in ready order. */
export function readOwnNodeRunFactsSync(
	db: Pick<StorageTransaction, "sqlite">,
	flowRunId: string,
): FlowRunNodeRunFact[] {
	return db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.flow_run_id, node.graph_node_id, node.attempt,
			       node.status, node.ready_event_seq,
			       (SELECT MAX(event.event_seq) FROM events event
			         WHERE event.event_type='node_run.terminal'
			           AND event.subject_kind='node_run'
			           AND event.subject_id=node.node_run_id) AS terminal_event_seq,
			       result.value_kind, result.json_body
			FROM node_runs node LEFT JOIN node_results result
			  ON result.node_run_id=node.node_run_id
			WHERE node.flow_run_id=? ORDER BY node.ready_event_seq, node.attempt
		`)
		.all(flowRunId) as FlowRunNodeRunFact[];
}

/**
 * A continued Run inherits the parent's (and, transitively, its ancestors')
 * successful attempts that ended before the continuation point. Attempts that
 * were ready or running at that point, including the chosen one, run again.
 */
export function readInheritedNodeRunFactsSync(
	db: Pick<StorageTransaction, "sqlite">,
	flowRunId: string,
): FlowRunNodeRunFact[] {
	const source = readFlowRunContinuationSourceSync(db, flowRunId);
	if (!source) return [];
	const extraIds = readFlowRunInheritedExtraIdsSync(db, flowRunId);
	return [
		...readInheritedNodeRunFactsSync(db, source.parent_flow_run_id),
		...readOwnNodeRunFactsSync(db, source.parent_flow_run_id),
	].filter(
		(run) =>
			run.status === "succeeded" &&
			run.terminal_event_seq !== null &&
			(run.terminal_event_seq < source.cut_event_seq || extraIds.has(run.node_run_id)),
	);
}

/**
 * Why a queued Run was refused before its first node (for example a
 * continuation that no longer applies), from its terminal Event.
 */
export function readFlowRunStartRefusalSync(
	db: Pick<StorageTransaction, "sqlite">,
	flowRunId: string,
): { code: string; message: string } | undefined {
	const row = db.sqlite
		.prepare(`
			SELECT json_extract(payload_json, '$.reason.code') AS code,
			       json_extract(payload_json, '$.reason.message') AS message
			FROM events WHERE event_type='flow_run.terminal' AND subject_kind='flow_run' AND subject_id=?
			ORDER BY event_seq LIMIT 1
		`)
		.get(flowRunId) as { code: string | null; message: string | null } | undefined;
	return row?.code ? { code: row.code, message: row.message ?? "" } : undefined;
}

/** Why the runtime failed a Flow (error class/code, message, stage), from its terminal Event; absent on older events. */
export function readFlowRunTerminalFailureSync(
	db: Pick<StorageTransaction, "sqlite">,
	flowRunId: string,
): { kind: string; message: string; where: string } | undefined {
	const row = db.sqlite
		.prepare(`
			SELECT json_extract(payload_json, '$.failure.kind') AS kind,
			       json_extract(payload_json, '$.failure.message') AS message,
			       json_extract(payload_json, '$.failure.where') AS "where"
			FROM events WHERE event_type='flow_run.terminal' AND subject_kind='flow_run' AND subject_id=?
			ORDER BY event_seq LIMIT 1
		`)
		.get(flowRunId) as { kind: string | null; message: string | null; where: string | null } | undefined;
	return row?.kind ? { kind: row.kind, message: row.message ?? "", where: row.where ?? "unknown" } : undefined;
}

/**
 * How a continued Run's start variables were obtained, as recorded when it
 * started: `records`, `final_values`, or `recomputation` (rerunning
 * TypeScript of a Run that predates recorded writes).
 */
export function readContinuationRestoredFromSync(
	db: Pick<StorageTransaction, "sqlite">,
	flowRunId: string,
): string | undefined {
	const row = db.sqlite
		.prepare(`
			SELECT json_extract(payload_json, '$.variables_restored_from') AS restored_from
			FROM events WHERE event_type='flow_run.running' AND subject_kind='flow_run' AND subject_id=?
			ORDER BY event_seq LIMIT 1
		`)
		.get(flowRunId) as { restored_from: string | null } | undefined;
	return row?.restored_from ?? undefined;
}
