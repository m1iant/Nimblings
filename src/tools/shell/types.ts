import type { JsonValue, ShellConsoleOutputState } from "../../core";

export type ShellExecMode = "foreground" | "background";

export type ShellOutputLimit = {
	max_stdout_bytes: number;
	max_stderr_bytes: number;
};

export type ShellExecInput = {
	command: string;
	cwd?: string;
	shell?: string | boolean;
	env?: Record<string, string>;
	mode: ShellExecMode;
	timeout_ms?: number;
	stdin_text?: string;
	output_limit: ShellOutputLimit;
	ui_visibility?: "collapsed" | "visible";
	readiness?: Record<string, JsonValue>;
	/**
	 * Foreground only: after this many seconds (30 to 1000) a command that is still running is handed back as a background command.
	 * The tool arms the timer and writes the durable fact; the supervisor releases the command.
	 */
	handback_seconds?: number;
};

export type ShellCancellationReason = "cancelled" | "interrupted" | "host_closing";

export type ShellCancellationSignal = {
	readonly aborted: boolean;
	readonly reason?: ShellCancellationReason;
	onAbort?(listener: (reason: ShellCancellationReason) => void): void;
};

export type ShellOutputSnapshot = {
	text: string;
	bytes: number;
	truncated: boolean;
};

export type ShellOutputSpillSnapshot = {
	path: string;
	bytes: number;
	total_bytes: number;
	truncated: boolean;
};

export type ShellOutputSpillOptions = {
	spillDir: string;
	fileId: string;
	maxSpillBytes?: number;
	/** Re-verifies managed directory identities before opening a deferred spill file. */
	verifySpillDir?: () => boolean;
};

export type ShellOutputStreamName = "stdout" | "stderr";

export type ShellOutputChunk = {
	process_ref: string;
	stream: ShellOutputStreamName;
	sequence: number;
	text: string;
	bytes: number;
};

export type ShellOutputChunkSink = (chunk: ShellOutputChunk) => void;

export type ShellReadinessStatus = "ready" | "timeout" | "failed";

export type ShellReadinessResult = {
	kind: string;
	status: ShellReadinessStatus;
	matched?: string;
	host?: string;
	port?: number;
	url?: string;
	expected_status?: number;
	status_code?: number;
	message?: string;
	timeout_ms?: number;
};

export type ShellSupervisorError = {
	code: string;
	message: string;
	retryable?: boolean;
};

export type ShellSupervisorStatus = "ready" | "running" | "exited" | "failed";

export type ShellSupervisorStopStatus =
	| "not_found"
	| "exited"
	| "stopped"
	| "killed"
	| "kill_failed";

export type ShellSupervisorResult = {
	mode: ShellExecMode;
	command: string;
	cwd?: string;
	shell?: string | boolean;
	process_ref?: string;
	status: ShellSupervisorStatus;
	exit_code: number | null;
	signal: string | null;
	stdout: ShellOutputSnapshot;
	stderr: ShellOutputSnapshot;
	/** Foreground runs: stdout and stderr together in arrival order, head and tail kept when long. */
	output?: ShellOutputSnapshot;
	/** Full pre-truncation output written to disk when output exceeded in-memory limits. */
	spill?: ShellOutputSpillSnapshot;
	timed_out: boolean;
	duration_ms: number;
	readiness?: ShellReadinessResult;
	error?: ShellSupervisorError;
	/**
	 * A foreground command the user moved to the background while it ran: the result has mode
	 * "background" and the process_ref of the managed process the command now is.
	 */
	moved_to_background?: true;
};

/** What `detachForeground` did: released the command; it is not a running foreground command (ended, stopping, unknown); or `beforeRelease` refused. */
export type ShellDetachOutcome = "detached" | "not_foreground" | "refused";

/** A running or just-finished command's console output, for the page. */
export type ShellConsoleSnapshot = {
	process_ref: string;
	status: ShellSupervisorStatus;
	console: ShellConsoleOutputState;
	duration_ms: number;
};

/** Receives a command's final console output once its process has closed. */
export type ShellConsoleOutputSink = (record: {
	process_ref: string;
	console: ShellConsoleOutputState;
}) => void;

export type ManagedShellProcessSnapshot = {
	process_ref: string;
	command: string;
	cwd?: string;
	shell?: string | boolean;
	status: ShellSupervisorStatus;
	exit_code: number | null;
	signal: string | null;
	stdout: ShellOutputSnapshot;
	stderr: ShellOutputSnapshot;
	spill?: ShellOutputSpillSnapshot;
	duration_ms: number;
};

export type ShellSupervisorStopResult = {
	process_ref: string;
	found: boolean;
	status: ShellSupervisorStopStatus;
	stop_signal: string;
	escalated: boolean;
	exit_code: number | null;
	signal: string | null;
	stdout: ShellOutputSnapshot;
	stderr: ShellOutputSnapshot;
	spill?: ShellOutputSpillSnapshot;
	duration_ms: number;
};

