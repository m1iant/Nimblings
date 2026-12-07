import type { SessionDbHandle, SqliteParams } from "../../../../storage";

export interface RecoveryFactSnapshot {
	providerRequests: number;
	commands: number;
	operations: number;
	modelCalls: number;
	toolInvocations: number;
	shellProcesses: number;
	agentSpawns: number;
	inputRequests: number;
	conversationItems: number;
	turns: number;
	nodeRuns: number;
	flowRuns: number;
	events: number;
}

export interface DatabaseValidity {
	integrity: string;
	foreignKeyViolations: Array<Record<string, unknown>>;
}

export interface InterruptedUnknownClosureQuery {
	operationId?: string;
	turnIds?: readonly string[];
	nodeRunIds?: readonly string[];
	flowRunIds?: readonly string[];
}

export interface InterruptedUnknownClosure {
	operation: {
		operationId: string;
		status: string;
		outcome: string | null;
	} | null;
	turns: Array<{ turnId: string; status: string }>;
	nodeRuns: Array<{ nodeRunId: string; status: string }>;
	flowRuns: Array<{
		flowRunId: string;
		status: string;
	}>;
	events: {
		turnInterruptedRetryable: number;
		turnInterruptedRetried: number;
		nodeRecoveryEligible: number;
		flowRunTerminal: number;
	};
}

export interface RecoveryClosureExpectation {
	operation?: InterruptedUnknownClosure["operation"];
	turns?: InterruptedUnknownClosure["turns"];
	nodeRuns?: InterruptedUnknownClosure["nodeRuns"];
	flowRuns?: InterruptedUnknownClosure["flowRuns"];
	events?: Partial<InterruptedUnknownClosure["events"]>;
}

export interface RecoveredInputCancellation {
	request: {
		status: string;
		operationStatus: string;
		outcome: string | null;
	};
	events: Array<{ eventType: string; payloadJson: string }>;
}

const FACT_TABLES = {
	commands: "commands",
	operations: "operations",
	modelCalls: "model_calls",
	toolInvocations: "tool_invocations",
	shellProcesses: "shell_processes",
	agentSpawns: "agent_spawns",
	inputRequests: "input_requests",
	conversationItems: "conversation_items",
	turns: "turns",
	nodeRuns: "node_runs",
	flowRuns: "flow_runs",
	events: "events",
} as const;

export function readRecoveryFactSnapshot(
	db: SessionDbHandle,
	options: { providerRequests: number },
): RecoveryFactSnapshot {
	return {
		providerRequests: options.providerRequests,
		commands: tableCount(db, FACT_TABLES.commands),
		operations: tableCount(db, FACT_TABLES.operations),
		modelCalls: tableCount(db, FACT_TABLES.modelCalls),
		toolInvocations: tableCount(db, FACT_TABLES.toolInvocations),
		shellProcesses: tableCount(db, FACT_TABLES.shellProcesses),
		agentSpawns: tableCount(db, FACT_TABLES.agentSpawns),
		inputRequests: tableCount(db, FACT_TABLES.inputRequests),
		conversationItems: tableCount(db, FACT_TABLES.conversationItems),
		turns: tableCount(db, FACT_TABLES.turns),
		nodeRuns: tableCount(db, FACT_TABLES.nodeRuns),
		flowRuns: tableCount(db, FACT_TABLES.flowRuns),
		events: tableCount(db, FACT_TABLES.events),
	};
}

export function readDatabaseValidity(db: SessionDbHandle): DatabaseValidity {
	const integrity = db.sqlite.prepare("PRAGMA integrity_check").get() as {
		integrity_check: string;
	};
	return {
		integrity: integrity.integrity_check,
		foreignKeyViolations: db.sqlite
			.prepare("PRAGMA foreign_key_check")
			.all() as Array<Record<string, unknown>>,
	};
}

export function readInterruptedUnknownClosure(
	db: SessionDbHandle,
	query: InterruptedUnknownClosureQuery,
): InterruptedUnknownClosure {
	const turnIds = [...(query.turnIds ?? [])];
	const nodeRunIds = [...(query.nodeRunIds ?? [])];
	const flowRunIds = [...(query.flowRunIds ?? [])];
	const operation = query.operationId
		? (db.sqlite
				.prepare(
					`SELECT operation_id AS operationId,
					        operation_status AS status,
					        outcome
					 FROM operations
					 WHERE operation_id=?`,
				)
				.get(query.operationId) as InterruptedUnknownClosure["operation"])
		: null;

	return {
		operation,
		turns: rowsForIds<{ turnId: string; status: string }>(
			db,
			"SELECT turn_id AS turnId, status FROM turns",
			"turn_id",
			turnIds,
		),
		nodeRuns: rowsForIds<{ nodeRunId: string; status: string }>(
			db,
			"SELECT node_run_id AS nodeRunId, status FROM node_runs",
			"node_run_id",
			nodeRunIds,
		),
		flowRuns: rowsForIds<{
			flowRunId: string;
			status: string;
		}>(
			db,
			`SELECT flow_run_id AS flowRunId, status FROM flow_runs`,
			"flow_run_id",
			flowRunIds,
		),
		events: {
			turnInterruptedRetryable: eventCount(
				db,
				"turn.interrupted_retryable",
				turnIds,
			),
			turnInterruptedRetried: eventCount(
				db,
				"turn.interrupted_retried",
				turnIds,
			),
			nodeRecoveryEligible: eventCount(
				db,
				"node_run.recovery_eligible",
				nodeRunIds,
			),
			flowRunTerminal: eventCount(db, "flow_run.terminal", flowRunIds),
		},
	};
}

export function expectedRecoveryClosure(
	expectation: RecoveryClosureExpectation,
): InterruptedUnknownClosure {
	return {
		operation: expectation.operation ?? null,
		turns: sortedBy(expectation.turns ?? [], (row) => row.turnId),
		nodeRuns: sortedBy(expectation.nodeRuns ?? [], (row) => row.nodeRunId),
		flowRuns: sortedBy(expectation.flowRuns ?? [], (row) => row.flowRunId),
		events: {
			turnInterruptedRetryable: 0,
			turnInterruptedRetried: 0,
			nodeRecoveryEligible: 0,
			flowRunTerminal: 0,
			...expectation.events,
		},
	};
}

export function readRecoveredInputCancellation(
	db: SessionDbHandle,
	inputRequestId: string,
): RecoveredInputCancellation {
	return {
		request: db.sqlite
			.prepare(
				`SELECT request.status,
				        operation.operation_status AS operationStatus,
				        operation.outcome
				 FROM input_requests request JOIN operations operation
				   ON operation.operation_id=request.input_request_id
				 WHERE request.input_request_id=?`,
			)
			.get(inputRequestId) as RecoveredInputCancellation["request"],
		events: db.sqlite
			.prepare(
				`SELECT event_type AS eventType, payload_json AS payloadJson
				 FROM events
				 WHERE subject_kind='input_request' AND subject_id=?
				 ORDER BY event_seq`,
			)
			.all(inputRequestId) as RecoveredInputCancellation["events"],
	};
}

function tableCount(db: SessionDbHandle, table: string): number {
	return Number(
		(
			db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
				count: number;
			}
		).count,
	);
}

function rowsForIds<T>(
	db: SessionDbHandle,
	select: string,
	idColumn: string,
	ids: readonly string[],
): T[] {
	if (ids.length === 0) return [];
	const placeholders = ids.map(() => "?").join(", ");
	return db.sqlite
		.prepare(
			`${select} WHERE ${idColumn} IN (${placeholders}) ORDER BY ${idColumn}`,
		)
		.all(...ids) as T[];
}

function eventCount(
	db: SessionDbHandle,
	eventType: string,
	subjectIds: readonly string[],
): number {
	if (subjectIds.length === 0) return 0;
	const placeholders = subjectIds.map(() => "?").join(", ");
	return Number(
		(
			db.sqlite
				.prepare(
					`SELECT COUNT(*) AS count
					 FROM events
					 WHERE event_type=? AND subject_id IN (${placeholders})`,
				)
				.get(eventType, ...(subjectIds as SqliteParams[])) as { count: number }
		).count,
	);
}

function sortedBy<T>(rows: readonly T[], key: (row: T) => string): T[] {
	return [...rows].sort((left, right) => key(left).localeCompare(key(right)));
}
