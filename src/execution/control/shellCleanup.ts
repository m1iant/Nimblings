import {
	SHELL_PROCESS_PAGE_LIMIT,
	type ShellProcessDetailFact,
	listShellProcessesSync,
	readShellProcess,
	recordShellProcessStopSucceeded,
	type SessionDbHandle,
	settleManagedShell,
	type StorageReader,
} from "../../storage";
import type {
	ManagedShellProcessSnapshot,
	ToolTerminalPersistenceCleanupDiagnostic,
} from "../../tools";
import type {
	ExecutionCleanupFailure,
	ExecutionServicesDeps,
	ShellProcessCleanupReason,
	ShellProcessCleanupResult,
	FlowRunShellProcessController,
} from "../types";

type ManagedShellProcess = {
	process_ref: string;
	operation_id: string;
	operation_status: string;
	flow_run_id: string | null;
	node_run_id: string | null;
	turn_id: string | null;
	cleanup_policy: ShellProcessDetailFact["cleanup_policy"];
};

/**
 * What this host remembers about stopping a process, shared by the page's Stop and by lifecycle cleanup
 * (Flow end, Turn interrupt, Session close, recovery) so the page can tell a Stop that is still under way
 * from one that failed and may be asked again. Memory only: it means nothing after a host restart.
 */
export type ShellStopAttemptFact = {
	status: "kill_failed" | "error";
	at: string;
	message?: string;
};
const shellStopFailures = new Map<string, ShellStopAttemptFact>();
/** Processes this host stopped whose end confirmation could not be written yet (the error text). The process is gone; only the record is missing. */
const pendingEndConfirmations = new Map<string, string>();

/** The error text of an end confirmation this host still owes for `processRef`, or undefined. */
export function pendingEndConfirmation(processRef: string): string | undefined {
	return pendingEndConfirmations.get(processRef);
}

/** Tests only: forgets every owed end confirmation (the map is host-wide, and test processes reuse refs). */
export function resetPendingEndConfirmationsForTests(): void {
	pendingEndConfirmations.clear();
}

/** What a stopped-but-unconfirmed process is called in results: the process is stopped, its record needs checking. */
export const END_RECORD_PENDING_NOTE = "Process stopped; its end record is pending verification.";

/** Writes only the confirmation a stop owed (never a signal). "none": nothing was owed; "written"; "failed": still owed (the map keeps the newest error). */
export function writePendingEndConfirmation(db: SessionDbHandle, processRef: string, at: string): "none" | "written" | "failed" {
	if (!pendingEndConfirmations.has(processRef)) return "none";
	try {
		recordShellProcessStopSucceeded(db, { process_ref: processRef, at });
	} catch (error) {
		pendingEndConfirmations.set(processRef, error instanceof Error ? error.message : String(error));
		return "failed";
	}
	pendingEndConfirmations.delete(processRef);
	return "written";
}
const shellStopsInFlight = new Set<string>();
const shellStopChanged = new Set<string>();
const shellStopListeners = new Set<(processRef: string) => void>();
function shellStopTouched(processRef: string): void {
	shellStopChanged.add(processRef);
	for (const listener of [...shellStopListeners]) {
		try {
			listener(processRef);
		} catch {
			// A listener that fails must not break the stop it observes.
		}
	}
}
export const shellStopFacts = {
	/**
	 * Called at once whenever a process's stop facts change (a stop begins, ends, fails, or its failure is
	 * cleared). Host-wide: a listener checks the process belongs to its Session.
	 */
	subscribe(listener: (processRef: string) => void): () => void {
		shellStopListeners.add(listener);
		return () => {
			shellStopListeners.delete(listener);
		};
	},
	/** Put a change back for the push fallback without telling listeners again. */
	requeue(processRef: string): void {
		shellStopChanged.add(processRef);
	},
	failure: (processRef: string) => shellStopFailures.get(processRef),
	recordFailure(processRef: string, fact: ShellStopAttemptFact): void {
		shellStopFailures.set(processRef, fact);
		shellStopTouched(processRef);
	},
	clearFailure(processRef: string): void {
		if (shellStopFailures.delete(processRef)) shellStopTouched(processRef);
	},
	begin(processRef: string): void {
		shellStopsInFlight.add(processRef);
		shellStopTouched(processRef);
	},
	end(processRef: string): void {
		shellStopsInFlight.delete(processRef);
		shellStopTouched(processRef);
	},
	isInFlight: (processRef: string) => shellStopsInFlight.has(processRef),
	/** Processes whose stop facts changed since the last call; the push fallback announces them. */
	drainChanged(): string[] {
		const refs = [...shellStopChanged];
		shellStopChanged.clear();
		return refs;
	},
	reset(): void {
		shellStopFailures.clear();
		shellStopsInFlight.clear();
		shellStopChanged.clear();
	},
};

function now(deps: ExecutionServicesDeps): string {
	return deps.now?.() ?? new Date().toISOString();
}

export async function cleanupManagedShellProcessesForFlowRun(
	deps: ExecutionServicesDeps,
	input: { flowRunId: string; reason: string },
): Promise<void> {
	const result = await cleanupManagedShellProcesses(deps, {
		flowRunId: input.flowRunId,
		reason: cleanupReasonFromFlowRunTerminalReason(input.reason),
	});
	if ((result.failures?.length ?? 0) > 0) {
		throw new Error(
			`Flow Shell cleanup retained ${result.failures?.length ?? 0} live process owner(s).`,
		);
	}
}

export async function cleanupManagedShellProcesses(
	deps: ExecutionServicesDeps,
	input: {
		flowRunId?: string;
		nodeRunId?: string;
		turnId?: string;
		reason: ShellProcessCleanupReason;
		retryMcpServerIds?: readonly string[];
		skipMcpRuntimeCleanup?: boolean;
	},
): Promise<ShellProcessCleanupResult> {
	const processes = (await readManagedShellProcesses(deps.db)).filter(
		(process) =>
			(input.flowRunId === undefined ||
				process.flow_run_id === input.flowRunId) &&
			(input.nodeRunId === undefined ||
				process.node_run_id === input.nodeRunId) &&
			(input.turnId === undefined || process.turn_id === input.turnId),
	);
	const result: ShellProcessCleanupResult = {
		reason: input.reason,
		observations: [],
		skipped: [],
	};
	const failures: ExecutionCleanupFailure[] = [];
	for (const process of processes) {
		// A process an earlier cleanup stopped but could not write the end confirmation for: write only the record, never signal again.
		if (pendingEndConfirmations.has(process.process_ref)) {
			const written = writePendingEndConfirmation(deps.db, process.process_ref, now(deps));
			result.observations.push({
				processRef: process.process_ref,
				operationId: process.operation_id,
				flowRunId: process.flow_run_id ?? undefined,
				status: "stopped",
				...(written === "failed" ? { endConfirmationNotWritten: { message: pendingEndConfirmations.get(process.process_ref) ?? "", note: END_RECORD_PENDING_NOTE } } : {}),
			});
			continue;
		}
		const runtimeOwner = deps.shellProcessController?.snapshot?.(
			process.process_ref,
		);
		const operationIsActive = isActiveShellProcessStatus(
			process.operation_status,
		);
		if (!operationIsActive && !runtimeOwner) {
			result.skipped.push(shellProcessSkipped(process, "inactive"));
			continue;
		}
		if (!shouldCleanupShellProcess(process.cleanup_policy, input.reason)) {
			result.skipped.push(shellProcessSkipped(process, "lifecycle_policy"));
			continue;
		}
		if (!deps.shellProcessController) {
			if (!operationIsActive) {
				result.skipped.push(shellProcessSkipped(process, "inactive"));
				continue;
			}
			const lost = await appendShellProcessLostObserved(deps, process);
			if (lost.kind === "already_terminal") {
				result.skipped.push(shellProcessSkipped(process, "inactive"));
				continue;
			}
			result.observations.push({
				processRef: process.process_ref,
				operationId: process.operation_id,
				flowRunId: process.flow_run_id ?? undefined,
				status: "lost",
				latestEventSeq: lost.latest_event_seq,
			});
			result.latestEventSeq = lost.latest_event_seq;
			continue;
		}
		// The process can exit before its asynchronous observation reaches storage. Preserve that real end
		// before releasing the supervisor's record; a later close must not claim it caused the exit.
		const fenced = operationIsActive
			? runtimeOwner?.status === "exited"
				? await appendShellProcessNaturalExitObserved(deps, process, runtimeOwner)
				: appendShellProcessStopFence(deps, process, input.reason, runtimeOwner)
			: ({ kind: "already_terminal" } as const);
		shellStopFacts.begin(process.process_ref);
		let stopAttempt: Awaited<ReturnType<typeof stopShellProcessForCleanup>>;
		try {
			stopAttempt = await stopShellProcessForCleanup(
				deps.shellProcessController,
				process.process_ref,
				input.reason,
				{ db: deps.db, at: now(deps) },
			);
		} finally {
			shellStopFacts.end(process.process_ref);
		}
		if (stopAttempt.kind === "retry_required") {
			shellStopFacts.recordFailure(process.process_ref, {
				status: "kill_failed",
				at: now(deps),
				...(stopAttempt.failure.last_failure_code
					? { message: stopAttempt.failure.last_failure_code }
					: {}),
			});
			failures.push(stopAttempt.failure);
			continue;
		}
		shellStopFacts.clearFailure(process.process_ref);
		result.observations.push({
			processRef: process.process_ref,
			operationId: process.operation_id,
			flowRunId: process.flow_run_id ?? undefined,
			status: stopAttempt.stopResult.status,
			// The process is stopped; only its end record is missing. Both facts are kept, and nothing signals it again.
			...(stopAttempt.confirmation_write_failed !== undefined
				? { endConfirmationNotWritten: { message: stopAttempt.confirmation_write_failed, note: END_RECORD_PENDING_NOTE } }
				: {}),
			...(fenced.kind === "settled"
				? { latestEventSeq: fenced.latest_event_seq }
				: {}),
		});
		if (fenced.kind === "settled") {
			result.latestEventSeq = fenced.latest_event_seq;
		}
	}
	const terminalCompensation =
		await deps.toolInvocationService?.retryPendingTerminalPersistenceCleanups();
	for (const pending of terminalCompensation?.pending ?? []) {
		if (pending.resource_kind !== "shell_process") continue;
		if (
			(input.flowRunId !== undefined ||
				input.nodeRunId !== undefined ||
				input.turnId !== undefined) &&
			!processes.some((process) => process.process_ref === pending.resource_id)
		) {
			continue;
		}
		failures.push(shellProcessCleanupFailure(pending.resource_id, pending));
	}
	if (!input.skipMcpRuntimeCleanup) {
		const retryMcpServerIds = [
			...new Set(input.retryMcpServerIds ?? []),
		].sort();
		if (!deps.mcpRuntimeCleanupService && retryMcpServerIds.length > 0) {
			for (const serverId of retryMcpServerIds) {
				failures.push(mcpRuntimeCleanupFailure(serverId));
			}
		} else {
			try {
				const mcpCleanup =
					await deps.mcpRuntimeCleanupService?.cleanupMcpRuntime({
						flowRunId: input.flowRunId,
						nodeRunId: input.nodeRunId,
						turnId: input.turnId,
						reason: input.reason,
						...(retryMcpServerIds.length > 0 ? { retryMcpServerIds } : {}),
					});
				for (const serverId of mcpCleanup?.failedServerIds ?? []) {
					failures.push(mcpRuntimeCleanupFailure(serverId));
				}
			} catch {
				if (input.reason !== "turn_interrupted") {
					throw new Error("MCP runtime cleanup failed.");
				}
				if (retryMcpServerIds.length > 0) {
					for (const serverId of retryMcpServerIds) {
						failures.push(mcpRuntimeCleanupFailure(serverId));
					}
				} else {
					failures.push(mcpRuntimeCleanupFailure());
				}
			}
		}
	}
	if (failures.length > 0) result.failures = failures;
	return result;
}

export async function observeNaturalExitedShellProcesses(
	deps: ExecutionServicesDeps,
	snapshots: readonly ManagedShellProcessSnapshot[],
): Promise<ShellProcessCleanupResult> {
	const result: ShellProcessCleanupResult = {
		reason: "natural_exit",
		observations: [],
		skipped: [],
	};
	for (const snapshot of snapshots) {
		const process = await readManagedShellProcess(
			deps.db,
			snapshot.process_ref,
		);
		if (!process) {
			result.skipped.push({
				processRef: snapshot.process_ref,
				operationId: "",
				reason: "not_found",
			});
			continue;
		}
		if (!isActiveShellProcessStatus(process.operation_status)) {
			result.skipped.push(shellProcessSkipped(process, "inactive"));
			continue;
		}
		const observed = await appendShellProcessNaturalExitObserved(
			deps,
			process,
			snapshot,
		);
		if (observed.kind === "already_terminal") {
			result.skipped.push(shellProcessSkipped(process, "inactive"));
			continue;
		}
		result.observations.push({
			processRef: process.process_ref,
			operationId: process.operation_id,
			flowRunId: process.flow_run_id ?? undefined,
			status: "exited",
			latestEventSeq: observed.latest_event_seq,
		});
		result.latestEventSeq = observed.latest_event_seq;
	}
	return result;
}

export async function observeLostManagedShellProcesses(
	deps: ExecutionServicesDeps,
	processRefs: readonly string[],
): Promise<ShellProcessCleanupResult> {
	const result: ShellProcessCleanupResult = {
		reason: "lost_reconciliation",
		observations: [],
		skipped: [],
	};
	for (const processRef of processRefs) {
		const process = await readManagedShellProcess(deps.db, processRef);
		if (!process) {
			result.skipped.push({
				processRef,
				operationId: "",
				reason: "not_found",
			});
			continue;
		}
		if (!isActiveShellProcessStatus(process.operation_status)) {
			result.skipped.push(shellProcessSkipped(process, "inactive"));
			continue;
		}
		const observed = await appendShellProcessLostObserved(deps, process);
		if (observed.kind === "already_terminal") {
			result.skipped.push(shellProcessSkipped(process, "inactive"));
			continue;
		}
		result.observations.push({
			processRef: process.process_ref,
			operationId: process.operation_id,
			flowRunId: process.flow_run_id ?? undefined,
			status: "lost",
			latestEventSeq: observed.latest_event_seq,
		});
		result.latestEventSeq = observed.latest_event_seq;
	}
	return result;
}

type ShellSettlementObservation =
	| { kind: "settled"; latest_event_seq: number }
	| { kind: "already_terminal" };

export async function appendShellProcessNaturalExitObserved(
	deps: ExecutionServicesDeps,
	process: ManagedShellProcess,
	snapshot: ManagedShellProcessSnapshot,
): Promise<ShellSettlementObservation> {
	const settled = settleManagedShell(deps.db, {
		process_ref: process.process_ref,
		outcome:
			snapshot.exit_code === 0 && snapshot.signal === null
				? "success"
				: "failure",
		exit_code: snapshot.exit_code,
		signal: snapshot.signal,
		timed_out: false,
		stdout_bytes: snapshot.stdout.bytes,
		stderr_bytes: snapshot.stderr.bytes,
		stdout_truncated: snapshot.stdout.truncated,
		stderr_truncated: snapshot.stderr.truncated,
		stdout_tail: snapshot.stdout.text,
		stderr_tail: snapshot.stderr.text,
		diagnostics: {
			observation_kind: "natural_exit",
			status: snapshot.status,
			duration_ms: snapshot.duration_ms,
		},
		terminal_at: now(deps),
	});
	return settled.kind === "already_terminal"
		? settled
		: { kind: "settled", latest_event_seq: settled.terminal_event_seq };
}

export async function appendShellProcessLostObserved(
	deps: ExecutionServicesDeps,
	process: ManagedShellProcess,
): Promise<ShellSettlementObservation> {
	const settled = settleManagedShell(deps.db, {
		process_ref: process.process_ref,
		outcome: "unknown",
		exit_code: null,
		signal: null,
		stdout_bytes: 0,
		stderr_bytes: 0,
		stdout_truncated: false,
		stderr_truncated: false,
		stdout_tail: "",
		stderr_tail: "",
		diagnostics: {
			observation_kind: "lost",
			status: "lost",
			duration_ms: 0,
			error: {
				code: "shell_process_lost",
				message:
					"Shell process was active in storage but missing from the process supervisor during reconciliation.",
				retryable: false,
			},
		},
		terminal_at: now(deps),
	});
	return settled.kind === "already_terminal"
		? settled
		: { kind: "settled", latest_event_seq: settled.terminal_event_seq };
}

/**
 * Asks the host to stop one process (two signal attempts). When `record` is given and the stop succeeded (the host let go of the
 * process), the success is written down (a `shell_process.end_confirmed` by the system), so a later restart does not read the process
 * as unknown. Every caller that has the Session database passes it: the lifecycle cleanup, an Interrupt, a stopped Agent's processes.
 */
export async function stopShellProcessForCleanup(
	controller: FlowRunShellProcessController,
	processRef: string,
	/** Why the host stops it; the page's own Stop has no lifecycle reason. */
	reason: ShellProcessCleanupReason | undefined,
	record?: { db: SessionDbHandle; at: string },
	signal = "SIGTERM",
): Promise<StopShellProcessForCleanupResult> {
	let lastResult: ShellProcessTerminalCleanupResult | undefined;
	let lastAttempt: "kill_failed" | "threw" = "kill_failed";
	for (let attempt = 1; attempt <= 2; attempt += 1) {
		try {
			lastResult = await controller.stop({
				processRef,
				signal,
				...(reason ? { reason } : {}),
			});
			lastAttempt = "kill_failed";
			if (
				lastResult.status !== "kill_failed" &&
				controller.snapshot?.(processRef) === undefined
			) {
				// The host stopped it. Writing the confirmation is a separate fact: a failed write is reported next to the stop, never
				// as a failed stop, and never a reason to signal again.
				if (record) {
					try {
						recordShellProcessStopSucceeded(record.db, { process_ref: processRef, at: record.at });
					} catch (error) {
						const text = error instanceof Error ? error.message : String(error);
						pendingEndConfirmations.set(processRef, text);
						return { kind: "terminal", stopResult: lastResult, confirmation_write_failed: text };
					}
				}
				return { kind: "terminal", stopResult: lastResult };
			}
		} catch {
			// The exact process owner remains registered and is retried below.
			lastAttempt = "threw";
		}
	}
	return {
		kind: "retry_required",
		failure: shellProcessCleanupFailure(processRef),
		last_attempt: lastAttempt,
	};
}

/**
 * The stop of one process the host still holds, with the facts the page reads: a Stop under way, and a failed one that may be
 * asked again (kept as long as this host holds the process). Used by a Stop that ends a background Agent; the lifecycle
 * cleanup above records the same facts itself.
 */
export async function stopShellProcessRecordingFacts(
	controller: FlowRunShellProcessController,
	processRef: string,
	reason: ShellProcessCleanupReason | undefined,
	at: string,
	db: SessionDbHandle,
	signal?: string,
): Promise<StopShellProcessForCleanupResult> {
	shellStopFacts.begin(processRef);
	let attempt: StopShellProcessForCleanupResult;
	try {
		attempt = await stopShellProcessForCleanup(controller, processRef, reason, { db, at }, signal);
	} finally {
		shellStopFacts.end(processRef);
	}
	if (attempt.kind === "retry_required") {
		shellStopFacts.recordFailure(processRef, { status: attempt.last_attempt === "threw" ? "error" : "kill_failed", at });
	} else {
		shellStopFacts.clearFailure(processRef);
	}
	return attempt;
}

type ShellProcessTerminalCleanupResult = Awaited<ReturnType<FlowRunShellProcessController["stop"]>>;

export type StopShellProcessForCleanupResult =
	| {
			kind: "terminal";
			stopResult: ShellProcessTerminalCleanupResult;
			/** Set when the host stopped the process but the record of its end could not be written (the error text). The process is not held; no signal is repeated for it. */
			confirmation_write_failed?: string;
	  }
	| {
			kind: "retry_required";
			failure: Extract<
				ExecutionCleanupFailure,
				{ component: "shell_process" }
			>;
			/** How the last attempt failed: the controller answered kill_failed, or it threw. */
			last_attempt: "kill_failed" | "threw";
	  };

export function appendShellProcessStopFence(
	deps: ExecutionServicesDeps,
	process: ManagedShellProcess,
	reason: ShellProcessCleanupReason = "flow_terminal",
	snapshot?: ManagedShellProcessSnapshot,
): ShellSettlementObservation {
	const outcome = reason === "turn_interrupted" ? "interrupted" : "cancelled";
	const settled = settleManagedShell(deps.db, {
		process_ref: process.process_ref,
		outcome,
		stdout_bytes: snapshot?.stdout.bytes,
		stderr_bytes: snapshot?.stderr.bytes,
		stdout_truncated: snapshot?.stdout.truncated,
		stderr_truncated: snapshot?.stderr.truncated,
		stdout_tail: snapshot?.stdout.text,
		stderr_tail: snapshot?.stderr.text,
		diagnostics: {
			observation_kind: "stop_fence",
			status: "stop_requested",
			stop_signal: "SIGTERM",
			cleanup_reason: reason,
			...(snapshot ? { pre_stop_snapshot_status: snapshot.status } : {}),
		},
		terminal_at: now(deps),
	});
	return settled.kind === "already_terminal"
		? settled
		: { kind: "settled", latest_event_seq: settled.terminal_event_seq };
}

export function isActiveShellProcessStatus(status: string): boolean {
	return status === "starting" || status === "running";
}

export function shouldCleanupShellProcess(
	value: unknown,
	reason: ShellProcessCleanupReason,
): boolean {
	if (value === undefined || value === null) return true;
	const key =
		reason === "session_close"
			? "kill_on_session_close"
			: "kill_on_flow_terminal";
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		((value as Record<string, unknown>)[key] === true || !(key in value))
	);
}

export function cleanupReasonFromFlowRunTerminalReason(
	reason: string,
): ShellProcessCleanupReason {
	return reason === "recovery_cancel_selected"
		? "recovery_cancel"
		: "flow_terminal";
}

export function shellProcessSkipped(
	process: ManagedShellProcess,
	reason: "inactive" | "lifecycle_policy",
) {
	return {
		processRef: process.process_ref,
		operationId: process.operation_id,
		flowRunId: process.flow_run_id ?? undefined,
		reason,
	};
}

async function readManagedShellProcesses(
	db: StorageReader,
): Promise<ManagedShellProcess[]> {
	const processes: ManagedShellProcess[] = [];
	let afterProcessRef: string | undefined;
	for (;;) {
		const page = await listShellProcessesSync(db, {
			afterProcessRef,
			limit: SHELL_PROCESS_PAGE_LIMIT,
		});
		processes.push(...page.map(managedShellProcessFromFact));
		if (page.length < SHELL_PROCESS_PAGE_LIMIT) return processes;
		afterProcessRef = page.at(-1)?.process_ref;
		if (!afterProcessRef) return processes;
	}
}

async function readManagedShellProcess(
	db: StorageReader,
	processRef: string,
): Promise<ManagedShellProcess | null> {
	const row = await readShellProcess(db, processRef);
	return row ? managedShellProcessFromFact(row) : null;
}

function managedShellProcessFromFact(
	row: ShellProcessDetailFact,
): ManagedShellProcess {
	return {
		process_ref: row.process_ref,
		operation_id: row.process_ref,
		operation_status: row.operation.operation_status,
		flow_run_id: row.flow_run_id ?? null,
		node_run_id: row.node_run_id ?? null,
		turn_id: row.turn_id ?? null,
		cleanup_policy: row.cleanup_policy,
	};
}

function shellProcessCleanupFailure(
	processRef: string,
	diagnostic?: Pick<
		ToolTerminalPersistenceCleanupDiagnostic,
		"attempts" | "fallback_terminal_failure_code" | "last_failure_code"
	>,
): Extract<ExecutionCleanupFailure, { component: "shell_process" }> {
	return {
		component: "shell_process",
		code: "shell_process_cleanup_failed",
		processRef,
		retryable: true,
		...(diagnostic
			? {
					attempts: diagnostic.attempts,
					...(diagnostic.fallback_terminal_failure_code
						? {
								fallback_terminal_failure_code:
									diagnostic.fallback_terminal_failure_code,
							}
						: {}),
					...(diagnostic.last_failure_code
						? { last_failure_code: diagnostic.last_failure_code }
						: {}),
				}
			: {}),
	};
}

function mcpRuntimeCleanupFailure(
	serverId?: string,
): Extract<ExecutionCleanupFailure, { component: "mcp_runtime" }> {
	return {
		component: "mcp_runtime",
		code: "mcp_runtime_cleanup_failed",
		...(serverId ? { serverId } : {}),
		retryable: true,
	};
}
