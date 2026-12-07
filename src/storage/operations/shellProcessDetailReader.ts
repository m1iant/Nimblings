import {
	type JsonValue,
} from "../../core";
import {
	operationDetailFactError,
} from "./operationDetailFactErrors";
import type {
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	type OperationDetailFacts,
	type OperationDetailOperation,
	type ShellCleanupPolicy,
	type ShellProcessDetailFact,
	type ShellProcessListOptions,
	type ShellProcessSqlRow,
	type ShellProcessTerminalFact,
	type ShellStoredOutputFact,
	type ToolInvocationDetailFact,
	asRecord,
	isTerminalOperation,
	jsonValue,
	operationFromFreshRow,
} from "./operationDetailFactReader";
import {
	invocationSurfaceForRow,
} from "./operationToolInvocationDetailReader";

export async function readShellProcess(
	db: StorageReader,
	processRef: string,
): Promise<ShellProcessDetailFact | null> {
	const row = db.sqlite
		.prepare(`${shellProcessSelectSql()}
			  AND shell.process_ref=@process_ref
			LIMIT 1`)
		.get({ process_ref: processRef }) as ShellProcessSqlRow | undefined;
	return row ? shellProcessFromRow(db, row) : null;
}

export async function listActiveShellProcesses(
	db: StorageReader,
	options: ShellProcessListOptions = {},
): Promise<ShellProcessDetailFact[]> {
	return listShellProcessesSync(db, { ...options, activeOnly: true });
}

export const SHELL_PROCESS_PAGE_LIMIT = 64;

export function requiredShellProcessByOperationSync(
	tx: StorageReader,
	operationId: string,
	operation: OperationDetailOperation,
	viewBoundary: OperationDetailFacts["view_boundary"],
): ShellProcessDetailFact {
	const shell = shellProcessByToolOperationSync(
		tx,
		operationId,
		operation,
		viewBoundary,
	);
	if (!shell || shell.process_ref !== operationId) {
		return operationDetailFactError(
			"operation_subtype_invalid",
			`Shell Operation ${operationId} has no exact ShellProcess child.`,
		);
	}
	return shell;
}

export function shellProcessByToolOperationSync(
	tx: StorageReader,
	operationId: string,
	visibleOperation?: OperationDetailOperation,
	viewBoundary: OperationDetailFacts["view_boundary"] = {
		kind: "current_latest",
	},
): ShellProcessDetailFact | null {
	const row = tx.sqlite
		.prepare(`${shellProcessSelectSql()}
			  AND (shell.origin_tool_invocation_id=@operation_id
			       OR shell.process_ref=@operation_id)
			ORDER BY shell.process_ref LIMIT 1`)
		.get({ operation_id: operationId }) as ShellProcessSqlRow | undefined;
	return row
		? shellProcessFromRow(tx, row, visibleOperation, viewBoundary)
		: null;
}

export function shellProcessForVisibleToolSnapshotSync(
	tx: StorageReader,
	tool: ToolInvocationDetailFact,
	viewBoundary: Extract<
		OperationDetailFacts["view_boundary"],
		{ kind: "event_snapshot" }
	>,
	readSnapshotOperation: (
		operationId: string,
	) => OperationDetailOperation | null,
): ShellProcessDetailFact | null {
	if (tool.tool_id !== "tool:shell.exec" || tool.result_json === undefined) {
		return null;
	}
	const structured = asRecord(asRecord(tool.result_json)?.structured);
	const processRef = structured?.process_ref;
	if (typeof processRef !== "string" || processRef.length === 0) return null;
	const operation = readSnapshotOperation(processRef);
	if (!operation) return null;
	const row = tx.sqlite
		.prepare(`${shellProcessSelectSql()}
			  AND shell.origin_tool_invocation_id=@operation_id
			  AND shell.process_ref=@process_ref
			LIMIT 1`)
		.get({
			operation_id: tool.tool_invocation_id,
			process_ref: processRef,
		}) as ShellProcessSqlRow | undefined;
	return row
		? shellProcessFromRow(tx, row, operation, viewBoundary)
		: operationDetailFactError(
				"operation_shell_process_invalid",
				`Visible Shell launcher ${tool.tool_invocation_id} names no exact ShellProcess child.`,
			);
}

export function listShellProcessesSync(
	tx: StorageReader,
	options: ShellProcessListOptions & { activeOnly?: boolean } = {},
): ShellProcessDetailFact[] {
	const limit = boundedShellProcessListLimit(options.limit);
	const rows = tx.sqlite
		.prepare(`${shellProcessSelectSql()}
			  AND (@active_only=0
			       OR process.operation_status IN ('starting', 'running'))
			  AND (@flow_run_id IS NULL
			       OR COALESCE(direct_node.flow_run_id, turn_node.flow_run_id)=@flow_run_id)
			  AND shell.process_ref>@after_process_ref
			ORDER BY shell.process_ref
			LIMIT @limit`)
		.all({
			active_only: options.activeOnly ? 1 : 0,
			flow_run_id: options.flowRunId ?? null,
			after_process_ref: options.afterProcessRef ?? "",
			limit: limit + 1,
		}) as ShellProcessSqlRow[];
	return rows.slice(0, limit).map((row) => shellProcessFromRow(tx, row));
}

function shellProcessSelectSql(): string {
	return `
		SELECT shell.process_ref, shell.origin_tool_invocation_id, shell.command,
		       shell.cwd, shell.shell, shell.readiness_json, shell.exit_code,
		       shell.signal, shell.timed_out, shell.stdout_bytes, shell.stderr_bytes,
		       shell.stdout_truncated, shell.stderr_truncated, shell.stdout_tail,
		       shell.stderr_tail, shell.diagnostics_json,
		       process.operation_status, process.outcome, process.created_at,
		       process.started_at, process.updated_at, process.terminal_at,
		       tool.direct_input_json, source_item.json_body AS source_input_json,
		       tool.source_model_call_id,
		       COALESCE(tool.direct_turn_id, model.turn_id) AS turn_id,
		       turn_row.conversation_id,
		       COALESCE(tool.direct_node_run_id, turn_node.node_run_id) AS node_run_id,
		       COALESCE(direct_node.flow_run_id, turn_node.flow_run_id) AS flow_run_id,
		       COALESCE(direct_node.graph_node_id, turn_node.graph_node_id) AS graph_node_id,
		       COALESCE(direct_flow.graph_snapshot_id, turn_flow.graph_snapshot_id) AS graph_snapshot_id,
		       tool.direct_node_run_id, actor.actor_kind,
		       EXISTS(SELECT 1 FROM agent_spawns spawn JOIN turns spawned_turn ON spawned_turn.turn_id=spawn.child_turn_id
		              WHERE spawned_turn.actor_id=turn_row.actor_id) AS is_spawned_agent
		FROM shell_processes shell
		JOIN operations process ON process.operation_id=shell.process_ref
		JOIN tool_invocations tool
		  ON tool.tool_invocation_id=shell.origin_tool_invocation_id
		JOIN operations launcher_operation
		  ON launcher_operation.operation_id=tool.tool_invocation_id
		LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
		LEFT JOIN conversation_items source_item
		  ON source_item.item_id=tool.source_tool_call_item_id
		LEFT JOIN conversation_items result_item
		  ON result_item.item_id=tool.result_item_id
		LEFT JOIN turns turn_row
		  ON turn_row.turn_id=COALESCE(tool.direct_turn_id, model.turn_id)
		LEFT JOIN actors actor ON actor.actor_id=turn_row.actor_id
		LEFT JOIN node_runs direct_node
		  ON direct_node.node_run_id=tool.direct_node_run_id
		LEFT JOIN flow_runs direct_flow
		  ON direct_flow.flow_run_id=direct_node.flow_run_id
		LEFT JOIN node_runs turn_node ON turn_node.node_run_id=turn_row.node_run_id
		LEFT JOIN flow_runs turn_flow ON turn_flow.flow_run_id=turn_node.flow_run_id
		WHERE tool.tool_id='tool:shell.exec'
		  AND launcher_operation.operation_status='finished'
		  AND launcher_operation.outcome='success'
		  AND (
		    (tool.source_model_call_id IS NULL
		      AND json_extract(tool.result_json, '$.process_ref')=shell.process_ref)
		    OR (tool.source_model_call_id IS NOT NULL
		      AND json_extract(
		        result_item.json_body,
		        '$.payload.structured.process_ref'
		      )=shell.process_ref)
		  )`;
}

function boundedShellProcessListLimit(limit: number | undefined): number {
	if (limit === undefined) return SHELL_PROCESS_PAGE_LIMIT;
	if (!Number.isSafeInteger(limit) || limit < 1) {
		throw new Error(
			"Fresh ShellProcess list limit must be a positive safe integer.",
		);
	}
	return Math.min(limit, SHELL_PROCESS_PAGE_LIMIT);
}

function shellProcessFromRow(
	tx: StorageReader,
	row: ShellProcessSqlRow,
	visibleOperation: OperationDetailOperation = operationFromShellRow(row),
	viewBoundary: OperationDetailFacts["view_boundary"] = {
		kind: "current_latest",
	},
): ShellProcessDetailFact {
	const diagnostics = jsonValue(row.diagnostics_json);
	if (
		visibleOperation.operation_kind !== "shell" ||
		visibleOperation.operation_id !== row.process_ref
	) {
		return operationDetailFactError(
			"operation_shell_process_invalid",
			`ShellProcess ${row.process_ref} has a mismatched lifecycle owner.`,
		);
	}
	const readiness = shellLifecycleEventVisible(
		tx,
		row.process_ref,
		"operation.running",
		viewBoundary,
	)
		? jsonValue(row.readiness_json)
		: undefined;
	const input = shellLauncherInput(row);
	const invocationSurface = invocationSurfaceForRow(tx, row);
	const terminalVisible = isTerminalOperation(visibleOperation);
	return {
		process_ref: row.process_ref,
		origin_tool_invocation_id: row.origin_tool_invocation_id,
		operation: visibleOperation,
		tool_id: "tool:shell.exec",
		...(invocationSurface ? { invocation_surface: invocationSurface } : {}),
		command: row.command,
		cwd: row.cwd ?? undefined,
		shell: row.shell ?? undefined,
		readiness_json: readiness,
		cleanup_policy: shellCleanupPolicy(input?.async_lifecycle),
		...(terminalVisible
			? {
					terminal: shellTerminalFact(row, visibleOperation, diagnostics),
					stdout: shellStoredOutputFact(
						row.stdout_bytes,
						row.stdout_truncated,
						row.stdout_tail,
					),
					stderr: shellStoredOutputFact(
						row.stderr_bytes,
						row.stderr_truncated,
						row.stderr_tail,
					),
					diagnostics_json: diagnostics,
				}
			: {}),
		conversation_id: row.conversation_id ?? undefined,
		turn_id: row.turn_id ?? undefined,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_snapshot_id: row.graph_snapshot_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
		model_call_id: row.source_model_call_id ?? undefined,
	};
}

function operationFromShellRow(
	row: ShellProcessSqlRow,
): OperationDetailOperation {
	return operationFromFreshRow({
		operation_id: row.process_ref,
		operation_kind: "shell",
		operation_status: row.operation_status,
		outcome: row.outcome,
		created_at: row.created_at,
		started_at: row.started_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at,
	});
}

function shellLifecycleEventVisible(
	tx: StorageReader,
	processRef: string,
	eventType: "operation.running",
	viewBoundary: OperationDetailFacts["view_boundary"],
): boolean {
	return (
		(
			tx.sqlite
				.prepare(`
				SELECT EXISTS(
				  SELECT 1 FROM events
				  WHERE operation_id=@process_ref AND event_type=@event_type
				    AND (@event_seq IS NULL OR event_seq<=@event_seq)
				) AS visible
			`)
				.get({
					process_ref: processRef,
					event_type: eventType,
					event_seq:
						viewBoundary.kind === "event_snapshot"
							? viewBoundary.event_seq
							: null,
				}) as { visible: number }
		).visible === 1
	);
}

function shellLauncherInput(
	row: Pick<ShellProcessSqlRow, "direct_input_json" | "source_input_json">,
): Record<string, JsonValue> | undefined {
	const direct = asRecord(jsonValue(row.direct_input_json));
	if (direct) return direct;
	const source = asRecord(jsonValue(row.source_input_json));
	return asRecord(source?.arguments_json);
}

function shellCleanupPolicy(
	value: JsonValue | undefined,
): ShellCleanupPolicy | undefined {
	const record = asRecord(value);
	if (!record) return undefined;
	const policy: ShellCleanupPolicy = {};
	if (typeof record.kill_on_flow_terminal === "boolean") {
		policy.kill_on_flow_terminal = record.kill_on_flow_terminal;
	}
	if (typeof record.kill_on_session_close === "boolean") {
		policy.kill_on_session_close = record.kill_on_session_close;
	}
	return Object.keys(policy).length > 0 ? policy : undefined;
}

function shellStoredOutputFact(
	bytes: number,
	truncated: number,
	tail: string | null,
): ShellStoredOutputFact {
	return {
		bytes,
		truncated: truncated === 1,
		tail: tail ?? undefined,
	};
}

function shellTerminalFact(
	row: ShellProcessSqlRow,
	operation: OperationDetailOperation,
	diagnostics: JsonValue | undefined,
): ShellProcessTerminalFact {
	if (!operation.outcome) {
		return operationDetailFactError(
			"operation_shell_process_invalid",
			`Terminal ShellProcess ${row.process_ref} has no outcome.`,
		);
	}
	if (operation.outcome === "denied" || operation.outcome === "invalid") {
		return operationDetailFactError(
			"operation_shell_process_invalid",
			`Denied or invalid Shell launcher ${row.origin_tool_invocation_id} cannot own ShellProcess ${row.process_ref}.`,
		);
	}
	const hasExit = row.exit_code !== null;
	const hasSignal = row.signal !== null;
	const hasTimedOut = row.timed_out !== null;
	const processTerminalOutcome =
		operation.outcome === "success" || operation.outcome === "failure";
	if (
		(processTerminalOutcome && !hasTimedOut) ||
		(!processTerminalOutcome && (hasExit || hasSignal || hasTimedOut)) ||
		(row.timed_out === 0 && hasExit === hasSignal) ||
		(operation.outcome === "unknown" &&
			operation.operation_status !== "crashed") ||
		(operation.outcome !== "unknown" &&
			operation.operation_status === "crashed")
	) {
		return operationDetailFactError(
			"operation_shell_process_invalid",
			`Terminal ShellProcess ${row.process_ref} has contradictory lifecycle fields.`,
		);
	}
	if (
		operation.operation_status === "crashed" &&
		operation.outcome === "unknown" &&
		asRecord(diagnostics)?.observation_kind === "lost"
	) {
		return { kind: "unknown" };
	}
	if (operation.operation_status === "crashed") return { kind: "crashed" };
	if (operation.outcome === "cancelled") return { kind: "cancelled" };
	if (operation.outcome === "interrupted") return { kind: "interrupted" };
	if (operation.outcome === "unknown") return { kind: "unknown" };
	if (row.timed_out === 1) {
		return {
			kind: "timeout",
			timed_out: true,
			exit_code: row.exit_code ?? undefined,
			signal: row.signal ?? undefined,
		};
	}
	if (row.signal !== null) {
		return { kind: "signal", signal: row.signal, timed_out: false };
	}
	if (row.exit_code !== null) {
		return { kind: "exit", exit_code: row.exit_code, timed_out: false };
	}
	return operationDetailFactError(
		"operation_shell_process_invalid",
		`Terminal ShellProcess ${row.process_ref} has no explicit terminal shape.`,
	);
}
