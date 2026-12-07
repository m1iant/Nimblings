import {
	CONSECUTIVE_FAILURE_LIMIT,
	NODE_EXECUTION_LIMIT,
	resolveWorkCountLimit,
	type WorkCountLimit,
} from "../../core";
import {
	parseEventDraft,
	type StoredEventDraft,
} from "../eventWriter";
import {
	pauseFlowRunAtSafeBoundaryInTx,
	settleFlowRunPauseWithParkedReadyNodeInTx,
} from "../sessions/executionDependencyFactOwner";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";

import { nodeWorkProtectionSchema, type NodeWorkProtection } from "./nodeWorkCountSchemas";
export * from "./nodeWorkCountSchemas";

export type NodeWorkCount = {
	execution_count: number;
	consecutive_failures: number;
	last_failure_event_seq: number;
};

/** Counts the attempts that entered execution (`node_run.execution_entered`). */
export function readNodeWorkCountSync(
	tx: StorageReader,
	flowRunId: string,
	graphNodeId?: string,
): NodeWorkCount {
	const rows = entryRows(tx, flowRunId, graphNodeId);
	const counts: NodeWorkCount = {
		execution_count: rows.length,
		consecutive_failures: 0,
		last_failure_event_seq: 0,
	};
	if (graphNodeId === undefined) return counts;
	const terminals = tx.sqlite
		.prepare(`SELECT event.event_seq,node.node_run_id,node.error_json,json_extract(event.payload_json,'$.status') AS status
		FROM events event JOIN node_runs node ON node.node_run_id=event.subject_id
		WHERE event.event_type='node_run.terminal' AND node.flow_run_id=? AND node.graph_node_id=? ORDER BY event.event_seq`)
		.all(flowRunId, graphNodeId) as {
		event_seq: number;
		node_run_id: string;
		error_json: string | null;
		status: string;
	}[];
	for (const terminal of terminals) {
		if (terminal.status === "succeeded") counts.consecutive_failures = 0;
		else if (terminal.status === "failed" && !ignoredFailure(tx, terminal)) {
			counts.consecutive_failures++;
			counts.last_failure_event_seq = terminal.event_seq;
		}
	}
	return counts;
}

export function nodeExecutionWasEnteredSync(
	tx: StorageReader,
	flowRunId: string,
	nodeRunId: string,
): boolean {
	return entryRows(tx, flowRunId).some((row) => row.node_run_id === nodeRunId);
}

export function checkNodeWorkAdmissionSync(
	tx: StorageReader,
	input: {
		flow_run_id: string;
		graph_node_id: string;
		node_run_id?: string;
		max_flow_entries?: WorkCountLimit;
		/** A Guard's current failure has not terminalized yet. */
		additional_failure?: number;
	},
): Omit<NodeWorkProtection, "node_run_id"> | undefined {
	if (
		input.node_run_id &&
		nodeExecutionWasEnteredSync(tx, input.flow_run_id, input.node_run_id)
	)
		return undefined;
	const counts = readNodeWorkCountSync(
		tx,
		input.flow_run_id,
		input.graph_node_id,
	);
	if (counts.execution_count >= NODE_EXECUTION_LIMIT)
		return {
			graph_node_id: input.graph_node_id,
			reason: "node_execution_limit",
			count: counts.execution_count,
			limit: NODE_EXECUTION_LIMIT,
		};
	const flowRunLimit = resolveWorkCountLimit(input.max_flow_entries);
	if (flowRunLimit !== null) {
		const flowRunCounts = readNodeWorkCountSync(tx, input.flow_run_id);
		if (flowRunCounts.execution_count >= flowRunLimit)
			return {
				graph_node_id: input.graph_node_id,
				reason: "flow_execution_limit",
				count: flowRunCounts.execution_count,
				limit: flowRunLimit,
			};
	}
	const failures =
		counts.consecutive_failures + (input.additional_failure ?? 0);
	if (
		failures >= CONSECUTIVE_FAILURE_LIMIT &&
		!(
			input.node_run_id &&
			readNodeManualRetryEventSync(
				tx,
				input.node_run_id,
				counts.last_failure_event_seq,
			) !== undefined
		)
	)
		return {
			graph_node_id: input.graph_node_id,
			reason: "node_failure_limit",
			count: failures,
			limit: CONSECUTIVE_FAILURE_LIMIT,
		};
	return undefined;
}

/** Must run inside the guarded Node start transaction with its ready→running transition. */
export function enterNodeExecutionInTx(
	tx: StorageTransaction,
	input: {
		flow_run_id: string;
		graph_node_id: string;
		node_run_id: string;
		max_flow_entries?: WorkCountLimit;
		at: string;
	},
): boolean {
	if (nodeExecutionWasEnteredSync(tx, input.flow_run_id, input.node_run_id))
		return true;
	const blocked = checkNodeWorkAdmissionSync(tx, input);
	if (blocked) {
		parkNodeWorkInTx(
			tx,
			{ ...blocked, node_run_id: input.node_run_id },
			input.flow_run_id,
			input.at,
		);
		return false;
	}
	append(tx, {
		event_type: "node_run.execution_entered",
		subject_kind: "node_run",
		subject_id: input.node_run_id,
		occurred_at: input.at,
		payload: {},
	});
	return true;
}

/** Preserve unstarted work and use the existing safe Pause lifecycle. */
export function parkNodeWorkInTx(
	tx: StorageTransaction,
	protection: NodeWorkProtection,
	flowRunId: string,
	at: string,
): void {
	append(tx, {
		event_type: "flow_run.work_protected",
		subject_kind: "flow_run",
		subject_id: flowRunId,
		occurred_at: at,
		payload: protection,
	});
	pauseFlowRunAtSafeBoundaryInTx(tx, flowRunId, at, { reason: protection.reason });
	try {
		settleFlowRunPauseWithParkedReadyNodeInTx(
			tx,
			flowRunId,
			protection.node_run_id,
			at,
		);
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!error.message.startsWith("flow_pause_not_safe:")
		)
			throw error;
	}
}

export function readFlowRunWorkProtectionSync(
	tx: StorageReader,
	flowRunId: string,
	maxFlowRunEntries?: WorkCountLimit,
):
	| (NodeWorkProtection & {
			event_seq: number;
			message: string;
			can_resume: boolean;
	  })
	| undefined {
	const row = tx.sqlite
		.prepare(`SELECT event.event_seq,event.payload_json FROM events event JOIN flow_runs flow ON flow.flow_run_id=event.subject_id
		WHERE flow.flow_run_id=? AND flow.status IN ('pausing','paused') AND event.event_type='flow_run.work_protected'
		AND NOT EXISTS(SELECT 1 FROM events resumed WHERE resumed.subject_id=flow.flow_run_id AND resumed.event_type='flow_run.work_resumed' AND resumed.caused_by_event_seq=event.event_seq)
		ORDER BY event.event_seq DESC LIMIT 1`)
		.get(flowRunId) as { event_seq: number; payload_json: string } | undefined;
	if (!row) return undefined;
	const stored = nodeWorkProtectionSchema.parse(JSON.parse(row.payload_json));
	const current = checkNodeWorkAdmissionSync(tx, {
		flow_run_id: flowRunId,
		graph_node_id: stored.graph_node_id,
		node_run_id: stored.node_run_id,
		max_flow_entries: maxFlowRunEntries,
	});
	const protection = { ...stored, ...current };
	const canResume = !current || current.reason === "node_failure_limit";
	const message =
		current?.reason === "node_failure_limit"
			? `${protection.graph_node_id} has ${protection.count} consecutive failures. Continue permits one attempt; a successful execution resets this count.`
			: current
				? `${protection.graph_node_id} reached ${protection.reason === "node_execution_limit" ? "its per-Flow execution limit" : "the Flow execution limit"} (${protection.count}/${protection.limit}). Stop this Flow and start a new Run.`
				: "The configured execution limit now permits this step.";
	return {
		...protection,
		event_seq: row.event_seq,
		can_resume: canResume,
		message,
	};
}

/** Written only by the user Command owner; exact Node identity makes the permit one-shot. */
export function resumeNodeWorkInTx(
	tx: StorageTransaction,
	input: {
		flow_run_id: string;
		client_command_id: string;
		max_flow_entries?: WorkCountLimit;
		at: string;
	},
): { code: string; message: string } | undefined {
	const protection = readFlowRunWorkProtectionSync(
		tx,
		input.flow_run_id,
		input.max_flow_entries,
	);
	if (!protection) return undefined;
	if (!protection.can_resume)
		return { code: protection.reason, message: protection.message };
	append(tx, {
		event_type: "flow_run.work_resumed",
		subject_kind: "flow_run",
		subject_id: input.flow_run_id,
		caused_by_event_seq: protection.event_seq,
		occurred_at: input.at,
		payload: {
			graph_node_id: protection.graph_node_id,
			node_run_id: protection.node_run_id,
			client_command_id: input.client_command_id,
		},
	});
	return undefined;
}

/** The Continue that permits one more attempt of a node stopped by the failure limit. */
export function readNodeManualRetryEventSync(
	tx: StorageReader,
	nodeRunId: string,
	afterFailure = 0,
): number | undefined {
	const continued = tx.sqlite
		.prepare(`SELECT event.event_seq FROM events event JOIN commands command ON command.client_command_id=json_extract(event.payload_json,'$.client_command_id')
		WHERE event.event_type='flow_run.work_resumed' AND json_extract(event.payload_json,'$.node_run_id')=?
		AND command.status='applied' AND command.command_type='flow.continue' AND command.target_flow_run_id=event.subject_id AND event.event_seq>? ORDER BY event.event_seq DESC LIMIT 1`)
		.get(nodeRunId, afterFailure) as { event_seq: number } | undefined;
	if (continued) return continued.event_seq;
	return undefined;
}

function entryRows(
	tx: StorageReader,
	flowRunId: string,
	graphNodeId?: string,
): { node_run_id: string }[] {
	// Look up each attempt's own events. Scanning all entry events for every
	// historical attempt makes admission checks grow quadratically per visit.
	return tx.sqlite
		.prepare(`SELECT node.node_run_id
		FROM node_runs node JOIN events entered INDEXED BY events_subject_seq_idx
		  ON entered.subject_kind='node_run' AND entered.subject_id=node.node_run_id AND entered.event_type='node_run.execution_entered'
		WHERE node.flow_run_id=? ${graphNodeId === undefined ? "" : "AND node.graph_node_id=?"}`)
		.all(
			flowRunId,
			...(graphNodeId === undefined ? [] : [graphNodeId]),
		) as { node_run_id: string }[];
}

function ignoredFailure(
	tx: StorageReader,
	row: { node_run_id: string; error_json: string | null },
): boolean {
	if (!row.error_json) return false;
	const parsed: unknown = JSON.parse(row.error_json);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return false;
	const error = parsed as {
		code?: string;
		diagnostics?: unknown;
	};
	const codes = Array.isArray(error.diagnostics)
		? error.diagnostics.map((d: unknown) =>
				d && typeof d === "object" && "code" in d ? d.code : undefined,
			)
		: [error.code];
	if (
		codes.length > 0 &&
		codes.every((code) =>
			[
				"TOOL_CONSECUTIVE_FAILURE_LIMIT",
				"NODE_CONSECUTIVE_FAILURE_LIMIT",
				"cancelled",
				"interrupted",
			].includes(typeof code === "string" ? code : ""),
		)
	)
		return true;
	if (!codes.includes("MODEL_CALL_FAILED")) return false;
	const latest = tx.sqlite
		.prepare(`SELECT call.error_json FROM model_calls call JOIN turns turn ON turn.turn_id=call.turn_id
		WHERE turn.node_run_id=? ORDER BY turn.turn_ordinal DESC,call.call_ordinal DESC LIMIT 1`)
		.get(row.node_run_id) as { error_json: string | null } | undefined;
	if (!latest?.error_json) return false;
	const model = JSON.parse(latest.error_json) as {
		code?: string;
		retryable?: boolean;
	};
	return (
		model.retryable === true &&
		[
			"provider_unavailable",
			"provider_rate_limited",
			"provider_timeout",
		].includes(model.code ?? "")
	);
}

function append(tx: StorageTransaction, draft: StoredEventDraft): number {
	const event = parseEventDraft(draft);
	return Number(
		tx.sqlite
			.prepare(
				`INSERT INTO events(event_type,occurred_at,subject_kind,subject_id,caused_by_event_seq,payload_json) VALUES(?,?,?,?,?,?)`,
			)
			.run(
				event.event_type,
				event.occurred_at,
				event.subject_kind,
				event.subject_id,
				event.caused_by_event_seq ?? null,
				stableJson(event.payload),
			).lastInsertRowid,
	);
}
