import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import type { CommandRequest } from "../commands/commandTypes";
import { readSessionKillInProgressSync } from "./sessionStopDeferral";

export type SessionExecutionState = {
	status: "running" | "pausing" | "paused";
	control_sequence: number;
	command_id?: string;
};

export function sessionExecutionAdmissionRejection(
	tx: StorageReader,
	request: CommandRequest,
): { code: string; message: string } | undefined {
	if (
		request.command_type === "session.pause" ||
		request.command_type === "session.continue"
	) {
		const current = readSessionExecutionStateSync(tx);
		if (
			!Number.isSafeInteger(request.expected_control_sequence) ||
			request.expected_control_sequence !== current.control_sequence ||
			(request.command_type === "session.pause") !==
				(current.status === "running")
		)
			return {
				code: "session_control_stale",
				message: "Session control changed; refresh before retrying.",
			};
	} else if (
		request.command_type === "graph.run" ||
		request.command_type === "turn.retry_interrupted" ||
		request.command_type === "flow.restart"
	) {
		// A Kill whose cleanup has not finished holds off every new start (a Stop never does).
		const kill = readSessionKillInProgressSync(tx);
		if (kill)
			return {
				code: "session_kill_in_progress",
				message: `A Session Kill is still cleaning up (${kill.stop_action_id}); try again when it has finished.`,
			};
		if (readSessionExecutionStateSync(tx).status !== "running")
			return {
				code: "session_execution_paused",
				message: "Continue the Session before starting Run, recovery or retry.",
			};
	}
	return undefined;
}

/** The applied Command is the only durable control owner. */
export function readSessionExecutionStateSync(
	tx: StorageReader,
): SessionExecutionState {
	const control = tx.sqlite
		.prepare(`
		SELECT command_id, command_type, queue_seq FROM commands
		WHERE queue_scope='session:execution-control' AND status='applied'
		ORDER BY queue_seq DESC LIMIT 1
	`)
		.get() as
		| { command_id: string; command_type: string; queue_seq: number }
		| undefined;
	const coordinate = {
		control_sequence: control?.queue_seq ?? 0,
		...(control ? { command_id: control.command_id } : {}),
	};
	if (control?.command_type !== "session.pause")
		return { status: "running", ...coordinate };
	const active = tx.sqlite
		.prepare(`
		SELECT 1 FROM operations operation
		LEFT JOIN tool_invocations tool ON tool.tool_invocation_id=operation.operation_id
		WHERE operation.operation_status IN ('starting','running')
		  AND operation.operation_kind <> 'shell'
		  AND (tool.tool_id IS NULL OR (
		    tool.tool_id <> 'tool:user.input_request'
		    AND (tool.tool_id <> 'tool:agent.spawn' OR NOT EXISTS (
		      SELECT 1 FROM agent_spawns spawn WHERE spawn.agent_spawn_id=tool.tool_invocation_id
		    ))
		    -- Captain waiting on the Flow its graph.run started: that Flow's own work is counted, the wait is not,
		    -- or a paused Flow and its waiting Captain would keep each other "pausing".
		    AND (tool.tool_id <> 'tool:graph.run' OR NOT EXISTS (
		      SELECT 1 FROM model_calls call
		      JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		      JOIN commands command ON command.command_type='graph.run' AND command.status='applied'
		        AND command.client_command_id='captain_run_' || call.turn_id || '_' || call.model_call_id || '_' || json_extract(call_item.json_body, '$.model_tool_call_id')
		      JOIN flow_runs flow ON flow.flow_run_id=command.applied_flow_run_id
		      WHERE call.model_call_id=tool.source_model_call_id
		    ))
		  )) LIMIT 1
	`)
		.get();
	return {
		status:
			active || (gates.get(tx.sqlite)?.activeGuards ?? 0) > 0
				? "pausing"
				: "paused",
		...coordinate,
	};
}

export class SessionExecutionPausedError extends Error {
	constructor(readonly controlSequence: number) {
		super(`session_execution_paused: ${controlSequence}`);
		this.name = "SessionExecutionPausedError";
	}
}

export function sessionExecutionTargetStoppedSync(
	tx: StorageReader,
	coordinate: { turn_id?: string; node_run_id?: string; flow_run_id?: string },
): boolean {
	const terminal = (
		table: "turns" | "node_runs" | "flow_runs",
		column: string,
		id: string,
	) => {
		const row = tx.sqlite
			.prepare(`SELECT status FROM ${table} WHERE ${column}=?`)
			.get(id) as { status: string } | undefined;
		return (
			!row ||
			["completed", "succeeded", "failed", "cancelled", "interrupted"].includes(
				row.status,
			)
		);
	};
	return Boolean(
		(coordinate.turn_id && terminal("turns", "turn_id", coordinate.turn_id)) ||
			(coordinate.node_run_id &&
				terminal("node_runs", "node_run_id", coordinate.node_run_id)) ||
			(coordinate.flow_run_id &&
				terminal("flow_runs", "flow_run_id", coordinate.flow_run_id)),
	);
}

/** Call only inside the same transaction that publishes the durable start. */
export function assertSessionExecutionAllowedInTx(
	tx: StorageReader,
): void {
	if (gates.get(tx.sqlite)?.shutdownError)
		throw gates.get(tx.sqlite)?.shutdownError;
	const state = readSessionExecutionStateSync(tx);
	if (state.status !== "running")
		throw new SessionExecutionPausedError(state.control_sequence);
}

/** A detached-process row is settlement of its already-admitted launcher Tool. */
export function assertSessionOperationStartAllowedInTx(
	tx: StorageReader,
	operationId: string,
): void {
	if (gates.get(tx.sqlite)?.shutdownError)
		throw gates.get(tx.sqlite)?.shutdownError;
	const state = readSessionExecutionStateSync(tx);
	if (state.status === "running") return;
	const admittedLauncher = tx.sqlite
		.prepare(`
		SELECT 1 FROM shell_processes shell
		JOIN events started ON started.operation_id=shell.origin_tool_invocation_id AND started.event_type='operation.starting'
		JOIN events paused ON paused.subject_kind='command' AND paused.subject_id=? AND paused.event_type='command.applied'
		WHERE shell.process_ref=? AND started.event_seq<paused.event_seq LIMIT 1
	`)
		.get(state.command_id ?? "", operationId);
	if (!admittedLauncher)
		throw new SessionExecutionPausedError(state.control_sequence);
}

type Gate = {
	listeners: Set<() => void>;
	activeGuards: number;
	shutdownError?: Error;
};
const gates = new WeakMap<object, Gate>();
function gateFor(db: StorageReader): Gate {
	let gate = gates.get(db.sqlite);
	if (!gate) {
		gate = { listeners: new Set(), activeGuards: 0 };
		gates.set(db.sqlite, gate);
	}
	return gate;
}

/** Call after committing control/stop, never from inside its transaction. */
export function notifySessionExecutionChanged(db: SessionDbHandle): void {
	for (const notify of [...gateFor(db).listeners]) notify();
}

/** Host shutdown releases parked callers without opening the durable fence. */
export function shutdownSessionExecutionGate(
	db: SessionDbHandle,
	error: Error,
): void {
	gateFor(db).shutdownError = error;
	notifySessionExecutionChanged(db);
}

/** Terminal cleanup may settle its own operations; late node/Flow result writers must yield. */
export function assertSessionRuntimeOpen(source: Pick<StorageTransaction, "sqlite">): void {
	const error = gates.get(source.sqlite)?.shutdownError;
	if (error) throw error;
}

/** An in-process wake signal is only a hint; every attempt rereads durable state. */
export async function waitForSessionExecution(
	db: StorageReader,
	options: { stopped?: () => boolean; onPark?: () => void } = {},
): Promise<void> {
	if (gateFor(db).shutdownError) throw gateFor(db).shutdownError;
	while (
		readSessionExecutionStateSync(db).status !== "running" &&
		!options.stopped?.()
	) {
		options.onPark?.();
		await new Promise<void>((resolve) => {
			const gate = gateFor(db);
			const wake = () => {
				gate.listeners.delete(wake);
				resolve();
			};
			gate.listeners.add(wake);
			// Register first, then recheck: Continue cannot fall in a lost-reminder gap.
			if (
				gate.shutdownError ||
				readSessionExecutionStateSync(db).status === "running" ||
				options.stopped?.()
			)
				wake();
		});
		if (gateFor(db).shutdownError) throw gateFor(db).shutdownError;
	}
}

/** The callback must synchronously own its entire durable start transaction. */
export async function runSessionExecutionStart<T>(
	db: StorageReader,
	start: () => T & (T extends PromiseLike<unknown> ? never : unknown),
	options: { stopped?: () => boolean; onPark?: () => void } = {},
): Promise<T> {
	for (;;) {
		await waitForSessionExecution(db, options);
		try {
			return start();
		} catch (error) {
			if (!(error instanceof SessionExecutionPausedError)) throw error;
			if (options.stopped?.()) throw error;
		}
	}
}

/** Guard checkers have no durable Operation subtype; track only current-process quiescence. */
export async function runSessionGuard<T>(
	db: SessionDbHandle,
	start: () => Promise<T>,
	options: { stopped?: () => boolean } = {},
): Promise<T> {
	await runSessionExecutionStart(
		db,
		() =>
			db.transaction((tx) => {
				assertSessionExecutionAllowedInTx(tx);
				gateFor(db).activeGuards += 1;
			}),
		options,
	);
	try {
		return await start();
	} finally {
		gateFor(db).activeGuards -= 1;
	}
}
