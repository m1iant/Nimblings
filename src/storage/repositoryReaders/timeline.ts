import {
	parseEventDraft,
	type StoredPreparedEvent,
} from "../eventWriter";
import {
	requireFlowRunAtSnapshot,
	resolveTimelineAncestry,
	resolveTimelineEventLocators,
} from "./timelineAncestry";
import type {
	StoredTimelineEvent,
	ReadTimelineEventsInput,
	TimelineEventPage,
	TimelineEventSubject,
	TimelineEventTarget,
	TimelineSubjectKind,
} from "./timelineTypes";
import { TimelineReadError } from "./timelineTypes";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { parseJsonValue } from "../utils";

const DEFAULT_TIMELINE_LIMIT = 50;
const MAX_TIMELINE_LIMIT = 100;

export async function readTimelineEvents(
	db: SessionDbHandle,
	input: ReadTimelineEventsInput = {},
): Promise<TimelineEventPage> {
	return db.transaction((tx) => readTimelineEventsSync(tx, input));
}

/**
 * Reads one normalized Event page inside the caller's SQLite snapshot. The
 * durable maximum, target validation, rows and immutable ancestry are all
 * observed by this same transaction.
 */
export function readTimelineEventsSync(
	tx: StorageReader,
	input: ReadTimelineEventsInput = {},
): TimelineEventPage {
	if (
		input.after_event_seq !== undefined &&
		input.before_event_seq !== undefined
	) {
		throw new TimelineReadError(
			"timeline_boundary_conflict",
			"after_event_seq and before_event_seq are mutually exclusive.",
		);
	}
	const target = normalizeTimelineTarget(input.target);
	const limit = normalizeTimelineLimit(input.limit);
	const currentEventSeq = readLatestEventSeqSync(tx);
	const snapshotEventSeq = normalizeSnapshotBoundary(
		input.through_event_seq,
		currentEventSeq,
	);
	if (target.kind === "flow_run") {
		requireFlowRunAtSnapshot(tx, target.flow_run_id, snapshotEventSeq);
	}
	const afterBoundary = normalizeOptionalBoundary(
		input.after_event_seq,
		"after_event_seq",
	);
	const beforeBoundary = normalizeOptionalBoundary(
		input.before_event_seq,
		"before_event_seq",
	);
	const order = afterBoundary === undefined ? "DESC" : "ASC";
	const query = timelineSelection(target, snapshotEventSeq, {
		after: afterBoundary,
		before: beforeBoundary,
	});
	const rows = tx.sqlite
		.prepare(
			`SELECT event.* FROM events event
			 WHERE ${query.whereSql}
			 ORDER BY event.event_seq ${order} LIMIT ?`,
		)
		.all(...query.params, limit + 1) as StoredEventRow[];
	const hasExtra = rows.length > limit;
	const selected = rows.slice(0, limit);
	const ordered = order === "DESC" ? [...selected].reverse() : selected;
	const events = ordered.map((row) =>
		resolveTimelineEvent(tx, row, target, snapshotEventSeq),
	);

	return {
		session_id: tx.session.session_id,
		target,
		snapshot_event_seq: snapshotEventSeq,
		events,
		limit,
		oldest_event_seq: events[0]?.event_seq,
		newest_event_seq: events.at(-1)?.event_seq,
		has_older:
			beforeBoundary !== undefined
				? hasExtra
				: afterBoundary !== undefined
					? timelineEventExists(
							tx,
							target,
							snapshotEventSeq,
							"<=",
							Math.min(afterBoundary, snapshotEventSeq),
						)
					: hasExtra,
		has_newer:
			afterBoundary !== undefined
				? hasExtra
				: beforeBoundary !== undefined
					? timelineEventExists(
							tx,
							target,
							snapshotEventSeq,
							">=",
							beforeBoundary,
						)
					: false,
	};
}

export function readLatestEventSeqSync(tx: StorageReader): number {
	return (
		tx.sqlite
			.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events")
			.get() as { event_seq: number }
	).event_seq;
}

export async function readLatestEventSeq(db: SessionDbHandle): Promise<number> {
	return db.transaction(readLatestEventSeqSync);
}

/** Pure decoder seam used by focused malformed-row tests. */
export function decodeTimelineRow(
	row: unknown,
): Omit<StoredTimelineEvent, "ancestry"> {
	const candidate = requireTimelineRowObject(row);
	const rawSubject = requireRawTimelineSubject(candidate);
	if (
		!Number.isSafeInteger(candidate.event_seq) ||
		Number(candidate.event_seq) <= 0
	) {
		throw contractError("Event sequence must be a positive safe integer.");
	}
	if (
		candidate.caused_by_event_seq !== null &&
		candidate.caused_by_event_seq !== undefined &&
		(!Number.isSafeInteger(candidate.caused_by_event_seq) ||
			Number(candidate.caused_by_event_seq) <= 0 ||
			Number(candidate.caused_by_event_seq) >= Number(candidate.event_seq))
	) {
		throw contractError("Event cause must identify an earlier Event.");
	}
	let payload: unknown;
	try {
		payload = parseJsonValue(
			requiredString(candidate.payload_json, "payload_json"),
		);
	} catch {
		throw contractError("Event payload is not valid JSON.");
	}
	let prepared: StoredPreparedEvent;
	try {
		prepared = parseEventDraft({
			event_type: candidate.event_type,
			occurred_at: candidate.occurred_at,
			...(candidate.caused_by_event_seq === null ||
			candidate.caused_by_event_seq === undefined
				? {}
				: { caused_by_event_seq: candidate.caused_by_event_seq }),
			...(rawSubject.kind === "operation"
				? { operation_id: rawSubject.operation_id }
				: {
						subject_kind: rawSubject.subject_kind,
						subject_id: rawSubject.subject_id,
					}),
			payload,
		});
	} catch (error) {
		throw contractError(
			error instanceof Error ? error.message : "Event contract is invalid.",
		);
	}
	const subject: TimelineEventSubject = rawSubject.kind === "operation"
		? { kind: "operation", operation_id: rawSubject.operation_id }
		: {
				kind: prepared.subject_kind as TimelineSubjectKind,
				subject_id: rawSubject.subject_id,
			};
	return {
		event_seq: Number(candidate.event_seq),
		event_type: prepared.event_type,
		occurred_at: prepared.occurred_at,
		...(prepared.caused_by_event_seq === null
			? {}
			: { caused_by_event_seq: prepared.caused_by_event_seq }),
		subject,
		payload: prepared.payload,
	};
}

const INVALID_SUBJECT_ENVELOPE =
	"Timeline Event row must be a plain object with exactly one subject form.";

function requireTimelineRowObject(
	row: unknown,
): Partial<StoredEventRow> {
	if (row === null || typeof row !== "object" || Array.isArray(row)) {
		throw contractError(INVALID_SUBJECT_ENVELOPE);
	}
	const prototype = Object.getPrototypeOf(row);
	if (prototype !== Object.prototype && prototype !== null) {
		throw contractError(INVALID_SUBJECT_ENVELOPE);
	}
	return row as Partial<StoredEventRow>;
}

function requireRawTimelineSubject(
	row: Partial<StoredEventRow>,
):
	| { kind: "operation"; operation_id: string }
	| { kind: "subject"; subject_kind: string; subject_id: string } {
	const hasOperation = row.operation_id != null;
	const hasSubjectKind = row.subject_kind != null;
	const hasSubjectId = row.subject_id != null;
	if (
		hasOperation &&
		!hasSubjectKind &&
		!hasSubjectId &&
		typeof row.operation_id === "string" &&
		row.operation_id.length > 0
	) {
		return { kind: "operation", operation_id: row.operation_id };
	}
	if (
		!hasOperation &&
		hasSubjectKind &&
		hasSubjectId &&
		typeof row.subject_kind === "string" &&
		row.subject_kind.length > 0 &&
		typeof row.subject_id === "string" &&
		row.subject_id.length > 0
	) {
		return {
			kind: "subject",
			subject_kind: row.subject_kind,
			subject_id: row.subject_id,
		};
	}
	throw contractError(INVALID_SUBJECT_ENVELOPE);
}

function resolveTimelineEvent(
	tx: StorageReader,
	row: StoredEventRow,
	target: TimelineEventTarget,
	snapshotEventSeq: number,
): StoredTimelineEvent {
	const decoded = decodeTimelineRow(row);
	const ancestry = resolveTimelineAncestry(
		tx,
		decoded.subject,
		snapshotEventSeq,
	);
	const eventLocators = resolveTimelineEventLocators(tx, decoded, ancestry);
	const locatedAncestry = { ...ancestry, ...eventLocators };
	if (
		target.kind === "flow_run" &&
		locatedAncestry.flow_run_id !== target.flow_run_id
	) {
		throw ownerMismatch(
			`Event ${decoded.event_seq} does not belong to FlowRun ${target.flow_run_id}.`,
		);
	}
	return { ...decoded, ancestry: locatedAncestry };
}

function timelineEventExists(
	tx: StorageReader,
	target: TimelineEventTarget,
	snapshotEventSeq: number,
	operator: "<=" | ">=",
	boundary: number,
): boolean {
	const query = timelineSelection(target, snapshotEventSeq, {
		extra: [`event.event_seq ${operator} ?`],
		extraParams: [boundary],
	});
	return (
		tx.sqlite
			.prepare(
				`SELECT 1 AS found FROM events event WHERE ${query.whereSql} LIMIT 1`,
			)
			.get(...query.params) != null
	);
}

export function timelineSelection(
	target: TimelineEventTarget,
	snapshotEventSeq: number,
	input: {
		after?: number;
		before?: number;
		extra?: string[];
		extraParams?: number[];
		/** Behavioral investigation includes the Flow's internal conversation work. */
		includeInternalFlowEvents?: boolean;
	},
): { whereSql: string; params: Array<string | number> } {
	const clauses = ["event.event_seq <= ?"];
	const params: Array<string | number> = [snapshotEventSeq];
	if (input.after !== undefined) {
		clauses.push("event.event_seq > ?");
		params.push(input.after);
	}
	if (input.before !== undefined) {
		clauses.push("event.event_seq < ?");
		params.push(input.before);
	}
	if (input.extra) {
		clauses.push(...input.extra);
		params.push(...(input.extraParams ?? []));
	}
	if (target.kind === "flow_run") {
		clauses.push(
			`(${flowRunTimelinePredicate(
				params,
				target.flow_run_id,
				snapshotEventSeq,
				input.includeInternalFlowEvents ?? false,
			)})`,
		);
	}
	return { whereSql: clauses.join(" AND "), params };
}

function flowRunTimelinePredicate(
	params: Array<string | number>,
	flowRunId: string,
	snapshotEventSeq: number,
	includeInternalFlowRunEvents: boolean,
): string {
	const flowRun = () => {
		params.push(flowRunId);
		return "?";
	};
	const snapshot = () => {
		params.push(snapshotEventSeq);
		return "?";
	};
	const nodeFlowRun = (column: string) =>
		`EXISTS (SELECT 1 FROM node_runs node
		         WHERE node.node_run_id=${column} AND node.flow_run_id=${flowRun()})`;
	const inputFlowRun = (column: string) => `EXISTS (
		SELECT 1 FROM input_requests request
		JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
		LEFT JOIN node_runs direct_node ON direct_node.node_run_id=tool.direct_node_run_id
		LEFT JOIN turns direct_turn ON direct_turn.turn_id=tool.direct_turn_id
		LEFT JOIN node_runs direct_turn_node ON direct_turn_node.node_run_id=direct_turn.node_run_id
		LEFT JOIN model_calls source_call ON source_call.model_call_id=tool.source_model_call_id
		LEFT JOIN turns source_turn ON source_turn.turn_id=source_call.turn_id
		LEFT JOIN node_runs source_node ON source_node.node_run_id=source_turn.node_run_id
		WHERE request.input_request_id=${column}
		  AND COALESCE(direct_node.flow_run_id, direct_turn_node.flow_run_id,
		               source_node.flow_run_id)=${flowRun()}
	)`;
	return [
		`event.subject_kind='flow_run' AND event.subject_id=${flowRun()}`,
		`event.subject_kind='node_run' AND ${nodeFlowRun("event.subject_id")}`,
		`event.subject_kind='node_result' AND EXISTS (
			SELECT 1 FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id
			WHERE result.node_result_id=event.subject_id AND node.flow_run_id=${flowRun()}
		)`,
		`event.subject_kind='output_node_emission' AND ${nodeFlowRun("event.subject_id")}`,
		`event.subject_kind='guard_check' AND EXISTS (
			SELECT 1 FROM guard_checks guard JOIN node_runs node ON node.node_run_id=guard.node_run_id
			WHERE guard.guard_check_id=event.subject_id AND node.flow_run_id=${flowRun()}
		)`,
		`event.subject_kind='guard_policy_decision' AND EXISTS (
			SELECT 1 FROM guard_policy_decisions decision JOIN node_runs node ON node.node_run_id=decision.node_run_id
			WHERE decision.policy_decision_id=event.subject_id AND node.flow_run_id=${flowRun()}
		)`,
		`event.subject_kind='turn' AND EXISTS (
			SELECT 1 FROM turns turn_row JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			WHERE turn_row.turn_id=event.subject_id AND node.flow_run_id=${flowRun()}
		)`,
		`event.subject_kind='input_request' AND ${inputFlowRun("event.subject_id")}`,
    ...(includeInternalFlowRunEvents ? [`event.subject_kind='conversation_item' AND EXISTS (
      SELECT 1 FROM conversation_items item
      JOIN turns turn_row ON turn_row.turn_id=item.producer_turn_id
      JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
      WHERE item.item_id=event.subject_id AND node.flow_run_id=${flowRun()}
    )`] : []),
		`event.subject_kind='command' AND EXISTS (
			SELECT 1 FROM commands command
			LEFT JOIN turns target_turn ON target_turn.turn_id=command.target_turn_id
			LEFT JOIN node_runs target_turn_node ON target_turn_node.node_run_id=target_turn.node_run_id
			LEFT JOIN turns applied_turn ON applied_turn.turn_id=command.applied_turn_id
			LEFT JOIN node_runs applied_turn_node ON applied_turn_node.node_run_id=applied_turn.node_run_id
			WHERE command.command_id=event.subject_id AND (
				command.target_flow_run_id=${flowRun()}
				OR target_turn_node.flow_run_id=${flowRun()}
				OR ${inputFlowRun("command.target_input_request_id")}
				OR (
					command.target_flow_run_id IS NULL
					AND command.target_turn_id IS NULL
					AND command.target_input_request_id IS NULL
					AND EXISTS (SELECT 1 FROM events applied_event
					        WHERE applied_event.event_type='command.applied'
					          AND applied_event.subject_kind='command'
					          AND applied_event.subject_id=command.command_id
					          AND applied_event.event_seq<=${snapshot()})
					AND (command.applied_flow_run_id=${flowRun()}
					     OR applied_turn_node.flow_run_id=${flowRun()})
				)
			)
		)`,
		`event.operation_id IS NOT NULL AND (
      ${includeInternalFlowRunEvents ? `EXISTS (SELECT 1 FROM model_calls model JOIN turns turn_row ON turn_row.turn_id=model.turn_id JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
              WHERE model.model_call_id=event.operation_id AND node.flow_run_id=${flowRun()})
      OR EXISTS (SELECT 1 FROM tool_invocations tool
                 LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
                 JOIN turns turn_row ON turn_row.turn_id=COALESCE(model.turn_id, tool.direct_turn_id)
                 JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
                 WHERE tool.tool_invocation_id=event.operation_id AND node.flow_run_id=${flowRun()})
      OR EXISTS (SELECT 1 FROM shell_processes shell
                 JOIN tool_invocations tool ON tool.tool_invocation_id=shell.origin_tool_invocation_id
                 LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
                 JOIN turns turn_row ON turn_row.turn_id=COALESCE(model.turn_id, tool.direct_turn_id)
                 JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
                 WHERE shell.process_ref=event.operation_id AND node.flow_run_id=${flowRun()}) OR ` : ""}
			EXISTS (SELECT 1 FROM typescript_executions execution JOIN node_runs node ON node.node_run_id=execution.node_run_id
			        WHERE execution.typescript_execution_id=event.operation_id AND node.flow_run_id=${flowRun()})
			OR EXISTS (SELECT 1 FROM tool_invocations tool JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			           WHERE tool.tool_invocation_id=event.operation_id AND node.flow_run_id=${flowRun()})
			OR EXISTS (SELECT 1 FROM shell_processes shell
			           JOIN tool_invocations tool ON tool.tool_invocation_id=shell.origin_tool_invocation_id
			           JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			           WHERE shell.process_ref=event.operation_id AND node.flow_run_id=${flowRun()})
		)`,
	]
		.map((part) => `(${part})`)
		.join(" OR ");
}

function normalizeTimelineTarget(
	target: TimelineEventTarget | undefined,
): TimelineEventTarget {
	if (!target || target.kind === "session") return { kind: "session" };
	if (!target.flow_run_id) {
		throw new TimelineReadError(
			"timeline_invalid_boundary",
			"FlowRun timeline target is missing flow_run_id.",
		);
	}
	return target;
}

function normalizeTimelineLimit(input: number | undefined): number {
	if (input === undefined) return DEFAULT_TIMELINE_LIMIT;
	if (!Number.isSafeInteger(input) || input <= 0) {
		throw new TimelineReadError(
			"timeline_invalid_limit",
			"Timeline limit must be a positive safe integer.",
		);
	}
	return Math.min(input, MAX_TIMELINE_LIMIT);
}

function normalizeOptionalBoundary(
	input: number | undefined,
	name: string,
): number | undefined {
	if (input === undefined) return undefined;
	if (!Number.isSafeInteger(input) || input < 0) {
		throw new TimelineReadError(
			"timeline_invalid_boundary",
			`${name} must be a non-negative safe integer.`,
		);
	}
	return input;
}

function normalizeSnapshotBoundary(
	input: number | undefined,
	current: number,
): number {
	const normalized = normalizeOptionalBoundary(input, "through_event_seq");
	if (normalized === undefined) return current;
	if (normalized > current) {
		throw new TimelineReadError(
			"timeline_future_snapshot",
			"through_event_seq is newer than the current durable Event boundary.",
		);
	}
	return normalized;
}

function requiredString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw contractError(`Event ${label} must be a non-empty string.`);
	}
	return value;
}

function contractError(message: string): TimelineReadError {
	return new TimelineReadError("timeline_event_contract_invalid", message);
}

function ownerMismatch(message: string): TimelineReadError {
	return new TimelineReadError("timeline_event_owner_mismatch", message);
}

type StoredEventRow = {
	event_seq: number;
	event_type: string;
	occurred_at: string;
	operation_id: string | null;
	caused_by_event_seq: number | null;
	subject_kind: string | null;
	subject_id: string | null;
	payload_json: string;
};
