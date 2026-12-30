import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { type Socket, createConnection } from "node:net";

import { ShellOutputBuffer } from "./outputBuffer";
import { ShellModelOutputBuffer } from "./modelOutputBuffer";
import { ShellOutputRouter } from "./outputRouter";
import { ShellOutputSpillWriter } from "./outputSpill";
import { type ParsedReadiness, parseReadiness } from "./readiness";
import type {
	ManagedShellProcessSnapshot,
	ShellCancellationReason,
	ShellCancellationSignal,
	ShellConsoleOutputSink,
	ShellConsoleSnapshot,
	ShellDetachOutcome,
	ShellExecInput,
	ShellOutputChunkSink,
	ShellOutputSnapshot,
	ShellOutputSpillOptions,
	ShellOutputSpillSnapshot,
	ShellReadinessResult,
	ShellSupervisorResult,
	ShellSupervisorStatus,
	ShellSupervisorStopResult,
} from "./types";

export type ProcessSupervisorOptions = {
	killGraceMs?: number;
	/** Final foreground wait after requesting SIGKILL, independent of TERM grace. */
	foregroundKillWaitMs?: number;
	defaultReadinessTimeoutMs?: number;
	now?: () => number;
	outputChunkSink?: ShellOutputChunkSink;
	consoleOutputSink?: ShellConsoleOutputSink;
	spawnObserver?: ProcessSupervisorSpawnObserver;
};

export type ProcessSupervisorObservedChild = Readonly<{
	pid: number;
	process_group_id: number | null;
	process_ref: string | null;
	stop(): Promise<void>;
	isTreeAlive(): boolean;
}>;

export type ProcessSupervisorPreparedSpawn = Readonly<{
	environment: Readonly<Record<string, string>>;
	spawned(control: ProcessSupervisorObservedChild): void;
	exited?(control: ProcessSupervisorObservedChild): void;
}>;

export type ProcessSupervisorSpawnObserver = Readonly<{
	prepareSpawn(input: Readonly<{
		mode: ShellExecInput["mode"];
		process_ref: string | null;
		command: string;
		cwd: string | undefined;
		managed_env?: Readonly<Record<string, string>>;
	}>): ProcessSupervisorPreparedSpawn;
}>;

/** Additional byte ceiling for merged model output; each stream's requested limit also applies. */
export const SHELL_MODEL_OUTPUT_BYTES = 40 * 1024;
/**
 * Commands run through pipes, so most tools would print no color. These ask them
 * to color their output as in a console; a variable the command sets itself wins.
 * The model's text has the color codes removed.
 */
export const MANAGED_SHELL_ENV_KEYS = [
	"NIMBLINGS_SCRATCH_DIR",
	"NIMBLINGS_RUN_DIR",
] as const;

export function extractManagedShellEnv(
	env: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
	if (!env) return undefined;
	const managed: Record<string, string> = {};
	for (const key of MANAGED_SHELL_ENV_KEYS) {
		const value = env[key];
		if (typeof value === "string" && value.length > 0) managed[key] = value;
	}
	return Object.keys(managed).length > 0 ? managed : undefined;
}

export const SHELL_COLOR_ENVIRONMENT: Readonly<Record<string, string>> = {
	FORCE_COLOR: "1",
	CLICOLOR_FORCE: "1",
	TERM: "xterm-256color",
};
const READINESS_PROBE_INTERVAL_MS = 50;
const READINESS_PROBE_ATTEMPT_TIMEOUT_MS = 250;
const OBSERVER_PREPARE_FAILED_CODE = "shell_observer_prepare_failed";
const OBSERVER_PREPARE_FAILED_MESSAGE =
	"Shell process observer failed to prepare.";
const OBSERVER_REGISTRATION_FAILED_CODE =
	"shell_observer_registration_failed";
const OBSERVER_REGISTRATION_FAILED_MESSAGE =
	"Shell process observer failed to register the child.";
const OBSERVER_CLEANUP_FAILED_CODE = "shell_observer_cleanup_failed";
const OBSERVER_CLEANUP_FAILED_MESSAGE =
	"Shell process observer cleanup failed; explicit process stop is required.";

type ManagedProcessRecord = {
	/** Cleanup ownership only: never a background command or a natural-exit notice. */
	foregroundUnconfirmed?: true;
	process_ref: string;
	input: ShellExecInput;
	child: ChildProcessWithoutNullStreams;
	stdout: ShellOutputBuffer;
	stderr: ShellOutputBuffer;
	console: ShellOutputRouter["console"];
	/** Both streams in arrival order without color codes, as the model reads them. */
	output?: ShellModelOutputBuffer;
	spill?: ShellOutputSpillWriter;
	releasePin?: () => void;
	stopPinWatch?: () => void;
	startedAt: number;
	status: ShellSupervisorStatus;
	exit_code: number | null;
	signal: string | null;
};

/** Offline test takeover of a real managed process, never a ToolResult. */
export type ShellProcessCheckpoint = {
	kind: "shell"; process_ref: string; input: ShellExecInput; environment: Record<string, string>;
	previous_pid: number; elapsed_ms: number;
	stdout: ReturnType<ShellOutputBuffer["checkpoint"]>; stderr: ReturnType<ShellOutputBuffer["checkpoint"]>;
	output?: ReturnType<ShellModelOutputBuffer["checkpoint"]>;
	console: import("../../core").ShellConsoleOutputState;
	output_offset: { stdout_bytes: number; stderr_bytes: number; next_sequence: number };
};

/** The internal process ref of a Shell Tool call; a background process's managed operation has this id. */
export function shellProcessRefForToolInvocation(toolInvocationId: string): string {
	return `process_${toolInvocationId}`;
}

/** The Tool call a process ref from `shellProcessRefForToolInvocation` belongs to. */
export function toolInvocationIdForShellProcessRef(processRef: string): string | undefined {
	return processRef.startsWith("process_") ? processRef.slice("process_".length) : undefined;
}

export class ShellProcessSupervisor {
	private readonly checkpointEnvironments = new WeakMap<ChildProcessWithoutNullStreams, Record<string, string>>();
	private readonly checkpointFrozen = new Set<string>();
	private readonly closedChildren = new WeakSet<ChildProcessWithoutNullStreams>();

	/** Only an explicit offline-test capability calls this; no persistence is changed. */
	async freezeForCheckpoint(processRef: string): Promise<ShellProcessCheckpoint> {
		const record = this.processes.get(processRef);
		if (!record || !["running", "ready"].includes(record.status) || !record.child.pid || record.foregroundUnconfirmed)
			throw new Error(`Checkpoint requires a running managed background Shell: ${processRef}`);
		process.kill(process.platform === "win32" ? record.child.pid : -record.child.pid, "SIGSTOP");
		this.checkpointFrozen.add(processRef);
		// Let already-read pipe chunks reach their existing sinks before taking the immutable copy.
		await new Promise<void>(resolve => setImmediate(resolve));
		if (!["running", "ready"].includes(record.status)) throw new Error("Checkpoint Shell ended while freezing.");
		const environment = this.checkpointEnvironments.get(record.child);
		if (!environment) throw new Error("Checkpoint Shell launch environment is unavailable.");
		const stdout = record.stdout.checkpoint(), stderr = record.stderr.checkpoint(), console = record.console.state();
		return { kind: "shell", process_ref: processRef, input: structuredClone(record.input), environment: { ...environment },
			previous_pid: record.child.pid, elapsed_ms: this.now() - record.startedAt, stdout, stderr,
			...(record.output ? { output: record.output.checkpoint() } : {}), console,
			output_offset: { stdout_bytes: stdout.totalBytes, stderr_bytes: stderr.totalBytes, next_sequence: console.next_sequence } };
	}

	releaseCheckpointFreeze(): void {
		for (const ref of this.checkpointFrozen) {
			const record = this.processes.get(ref);
			if (record?.child.pid) try { process.kill(process.platform === "win32" ? record.child.pid : -record.child.pid, "SIGCONT"); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
		}
		this.checkpointFrozen.clear();
	}
	private readonly processes = new Map<string, ManagedProcessRecord>();
	/** Foreground commands still running, by their internal process ref, for the live console view. */
	private readonly foregroundConsoles = new Map<
		string,
		{ console: ShellOutputRouter["console"]; startedAt: number }
	>();
	/** Foreground commands still running that can be released into a managed process, by their internal process ref. */
	private readonly foregroundDetachers = new Map<string, (beforeRelease: () => boolean) => ShellDetachOutcome>();
	private readonly terminalStops = new Set<string>();
	/** Callbacks told that a process ended by itself; they re-read the completed snapshot. */
	private readonly naturalExitListeners = new Set<() => void>();
	private readonly killGraceMs: number;
	private readonly foregroundKillWaitMs: number;
	private readonly defaultReadinessTimeoutMs: number;
	private readonly now: () => number;
	private readonly outputChunkSink?: ShellOutputChunkSink;
	private consoleOutputSink?: ShellConsoleOutputSink;
	private readonly spawnObserver?: ProcessSupervisorSpawnObserver;

	constructor(options: ProcessSupervisorOptions = {}) {
		this.killGraceMs = options.killGraceMs ?? 100;
		this.foregroundKillWaitMs = options.foregroundKillWaitMs ?? 5000;
		this.defaultReadinessTimeoutMs = options.defaultReadinessTimeoutMs ?? 5000;
		this.now = options.now ?? (() => Date.now());
		this.outputChunkSink = options.outputChunkSink;
		this.consoleOutputSink = options.consoleOutputSink;
		this.spawnObserver = options.spawnObserver;
	}

	/** Where each command's final console output is saved; the latest owner replaces an earlier one. */
	setConsoleOutputSink(sink: ShellConsoleOutputSink | undefined): void {
		this.consoleOutputSink = sink;
	}

	/** The console output of a running command (foreground or async) by its process ref. */
	consoleSnapshot(processRef: string): ShellConsoleSnapshot | undefined {
		const foreground = this.foregroundConsoles.get(processRef);
		if (foreground) {
			return {
				process_ref: processRef,
				status: "running",
				console: foreground.console.state(),
				duration_ms: this.now() - foreground.startedAt,
			};
		}
		const record = this.processes.get(processRef);
		if (!record) return undefined;
		return {
			process_ref: processRef,
			status: record.status,
			console: record.console.state(),
			duration_ms: this.now() - record.startedAt,
		};
	}

	/** Notification only: consumers read the completed snapshot and own persistence. */
	subscribeNaturalExits(listener: () => void): () => void {
		this.naturalExitListeners.add(listener);
		return () => this.naturalExitListeners.delete(listener);
	}

	async runForeground(
		input: ShellExecInput,
		options: {
			cancellation?: ShellCancellationSignal;
			/** Internal identity for the live console view; a foreground run has no managed process. */
			processRef?: string;
			spill?: ShellOutputSpillOptions;
			acquireBackgroundPin?: () => () => void;
		} = {},
	): Promise<ShellSupervisorResult> {
		const startedAt = this.now();
		const preCancelled = shellCancellationReason(options.cancellation);
		if (preCancelled) {
			const error = shellCancellationError(preCancelled);
			return this.failedWithoutSpawn(
				input,
				"foreground",
				error.code,
				error.message,
				undefined,
				startedAt,
			);
		}
		const spawned = await this.spawnShell(
			input,
			startedAt,
			options.processRef,
			undefined,
			options.spill,
			options.acquireBackgroundPin,
		);
		if (!spawned.ok) return spawned.result;

		const { child } = spawned;
		const processRef = options.processRef;
		if (processRef) {
			this.foregroundConsoles.set(processRef, { console: spawned.console, startedAt });
		}
		let stopReason: ShellStopReason | undefined;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let killTimeout: ReturnType<typeof setTimeout> | undefined;
		let finalTimeout: ReturnType<typeof setTimeout> | undefined;
		let closeUnconfirmed: (() => void) | undefined;
		// Set when the user moved the command to the background: a later cancellation of the call's Turn no longer reaches it.
		let released = false;
		const requestStop = (reason: ShellStopReason) => {
			if (released) return;
			if (!stopReason) stopReason = reason;
			this.terminateChild(child, "SIGTERM");
			killTimeout ??= setTimeout(() => {
				this.terminateChild(child, "SIGKILL");
				if (!released) finalTimeout ??= setTimeout(() => closeUnconfirmed?.(), this.foregroundKillWaitMs);
			}, this.killGraceMs);
		};

		if (input.timeout_ms !== undefined) {
			timeout = setTimeout(() => {
				requestStop("timeout");
			}, input.timeout_ms);
		}
		options.cancellation?.onAbort?.((reason) => {
			if (!released) requestStop(reason);
		});
		if (options.cancellation?.aborted) {
			requestStop(options.cancellation.reason ?? "cancelled");
		}

		return new Promise((resolve) => {
			let settled = false;
			let processError: Error | undefined;

			const settle = (
				exitCode: number | null,
				signal: NodeJS.Signals | null,
				error?: Error,
				unconfirmed = false,
			) => {
				if (settled) return;
				settled = true;
				released = true;
				if (timeout) clearTimeout(timeout);
				if (killTimeout) clearTimeout(killTimeout);
				if (finalTimeout) clearTimeout(finalTimeout);
				child.off("error", onError);
				child.off("close", onClose);
				if (processRef) {
					this.foregroundConsoles.delete(processRef);
					this.foregroundDetachers.delete(processRef);
				}
				if (unconfirmed || !this.closedChildren.has(child)) {
					spawned.markSpillIncomplete();
				}
				spawned.closeSpill();
				const stdoutSnapshot = spawned.stdout.snapshot();
				const stderrSnapshot = spawned.stderr.snapshot();
				const spillSnapshot = spawned.spillSnapshot();
				const cancellation =
					stopReason === "host_closing" ? {
						code: "shell_host_closing",
						message: "The host stopped this shell command while it was shutting down. The command was not started again.",
						retryable: false,
					} : stopReason === "cancelled" || stopReason === "interrupted"
						? shellCancellationError(stopReason)
						: undefined;
				const result = this.resultFromSnapshots({
						input,
						mode: "foreground",
						status: unconfirmed || error || cancellation ? "failed" : "exited",
						processRef: unconfirmed ? processRef : undefined,
						startedAt,
						exitCode,
						signal,
						stdout: stdoutSnapshot,
						stderr: stderrSnapshot,
						output: spawned.output.snapshot(),
						spill: spillSnapshot,
						timedOut: stopReason === "timeout",
						error: unconfirmed ? {
							code: "shell_close_unconfirmed",
							message: `No confirmation that the process closed was received within ${this.foregroundKillWaitMs} ms after SIGKILL was requested (${stopReason === "timeout" ? `timed out after ${input.timeout_ms} ms` : stopReason === "host_closing" ? "host closing" : "cancelled"}). The host still holds this command; whether it has stopped is not confirmed.`,
							retryable: false,
						} : error
							? {
									code: "shell_spawn_failed",
									message: error.message,
									retryable: false,
								}
							: cancellation,
					});
				if (unconfirmed) {
					const heldRef = processRef ?? this.nextObserverCleanupProcessRef(child.pid);
					const releasePin = onceCallback(options.acquireBackgroundPin?.());
					// The result owns the captured output now. Discard the buffers and drain
					// future bytes without retaining them while this process handle is held.
					spawned.discardOutput();
					const record: ManagedProcessRecord = {
						foregroundUnconfirmed: true, process_ref: heldRef,
						input: { command: input.command, cwd: input.cwd, shell: input.shell, mode: "foreground", output_limit: { max_stdout_bytes: 0, max_stderr_bytes: 0 } },
						child, stdout: spawned.stdout, stderr: spawned.stderr, console: spawned.console,
						releasePin,
						startedAt, status: "running", exit_code: exitCode, signal,
					};
					this.terminalStops.delete(heldRef);
					this.processes.set(heldRef, record);
					const schedulePinRelease = this.createProcessTreePinReleaser(record);
					child.once("close", (code, endedBy) => {
						record.status = "exited"; record.exit_code = code; record.signal = endedBy;
						schedulePinRelease();
						if (this.processes.get(heldRef) === record && !this.processTreeMayBeAlive(child)) {
							this.processes.delete(heldRef);
							this.terminalStops.add(heldRef);
						}
					});
					if (this.closedChildren.has(child)) schedulePinRelease();
				} else if (this.processTreeMayBeAlive(child)) {
					// A foreground leader exited while children in its process group kept running: retain scratch pin until the group exits.
					const releasePin = onceCallback(options.acquireBackgroundPin?.());
					this.watchProcessTreeExit(child, releasePin);
				}
				resolve(result);
			};

			const onError = (error: Error) => {
				if (child.pid === undefined) settle(null, null, error);
				else { processError = error; requestStop("cancelled"); }
			};
			const onClose = (code: number | null, signal: NodeJS.Signals | null) => settle(code, signal, processError);
			closeUnconfirmed = () => settle(child.exitCode, child.signalCode, undefined, true);
			child.once("error", onError);
			child.once("close", onClose);

			if (!processRef) return;
			// The user moves the running command to the background: it becomes a managed process like one started in background mode, and
			// this call returns an async-style result. All of it is one synchronous step, so a click cannot interleave with the exit.
			this.foregroundDetachers.set(processRef, (beforeRelease) => {
				if (settled || stopReason !== undefined) return "not_foreground";
				if (!beforeRelease()) return "refused";
				settled = true;
				released = true;
				if (timeout) clearTimeout(timeout);
				this.foregroundConsoles.delete(processRef);
				this.foregroundDetachers.delete(processRef);
				const releasePin = onceCallback(options.acquireBackgroundPin?.());
				const record: ManagedProcessRecord = {
					process_ref: processRef,
					input,
					child,
					stdout: spawned.stdout,
					stderr: spawned.stderr,
					console: spawned.console,
					output: spawned.output,
					spill: spawned.spill,
					releasePin,
					startedAt,
					status: "ready",
					exit_code: null,
					signal: null,
				};
				this.terminalStops.delete(processRef);
				this.processes.set(processRef, record);
				const schedulePinRelease = this.createProcessTreePinReleaser(record);
				child.once("close", (code, signal) => {
					record.exit_code = code;
					record.signal = signal;
					record.status = "exited";
					for (const listener of this.naturalExitListeners) listener();
					schedulePinRelease();
				});
				child.once("error", () => {
					record.status = "failed";
					record.exit_code = null;
					record.signal = null;
					if (!this.closedChildren.has(child)) record.spill?.markIncomplete();
					record.spill?.close();
					schedulePinRelease();
					if (!this.processTreeMayBeAlive(child)) {
						this.processes.delete(processRef);
					}
				});
				resolve({
					...this.resultFromSnapshots({
						input,
						mode: "background",
						status: "ready",
						processRef,
						startedAt,
						exitCode: null,
						signal: null,
						stdout: spawned.stdout.snapshot(),
						stderr: spawned.stderr.snapshot(),
						output: spawned.output.snapshot(),
						spill: spawned.spillSnapshot(),
						timedOut: false,
						readiness: { kind: "process_started", status: "ready" },
					}),
					moved_to_background: true,
				});
				return "detached";
			});
		});
	}

	/**
	 * Releases a running foreground command into a managed background process (the user's "Move to background"). `beforeRelease` runs
	 * first, synchronously, and writes the durable fact; when it returns false nothing is released. A command that already ended, is being
	 * stopped, or was never a foreground command of this supervisor is "not_foreground". The command keeps running: a later cancellation of the
	 * call's Turn and the foreground time limit no longer reach it; Stop and Kill do.
	 */
	detachForeground(processRef: string, beforeRelease: () => boolean): ShellDetachOutcome {
		const detach = this.foregroundDetachers.get(processRef);
		return detach ? detach(beforeRelease) : "not_foreground";
	}

	async startAsync(
		input: ShellExecInput,
		options: {
			processRef: string;
			cancellation?: ShellCancellationSignal;
			testCheckpoint?: ShellProcessCheckpoint;
			spill?: ShellOutputSpillOptions;
			acquireBackgroundPin?: () => () => void;
		},
	): Promise<ShellSupervisorResult> {
		const preCancelled = shellCancellationReason(options.cancellation);
		if (preCancelled) {
			const error = shellCancellationError(preCancelled);
			return this.failedWithoutSpawn(input, "background", error.code, error.message);
		}
		const readiness = parseReadiness(input);
		if (!readiness.ok) {
			return this.failedWithoutSpawn(
				input,
				"background",
				readiness.code,
				readiness.message,
				{
					kind: readiness.kind,
					status: "failed",
					message: readiness.message,
				},
			);
		}

		const startedAt = this.now();
		const spawned = await this.spawnShell(
			input,
			startedAt,
			options.processRef,
			options.testCheckpoint,
			options.spill,
			options.acquireBackgroundPin,
		);
		if (!spawned.ok) return spawned.result;

		const { child, stdout, stderr } = spawned;
		const releasePin = onceCallback(options.acquireBackgroundPin?.());
		const record: ManagedProcessRecord = {
			process_ref: options.processRef,
			input,
			child,
			stdout,
			stderr,
			console: spawned.console,
			output: spawned.output,
			spill: spawned.spill,
			releasePin,
			startedAt,
			status: "running",
			exit_code: null,
			signal: null,
		};
		this.terminalStops.delete(record.process_ref);
		this.processes.set(record.process_ref, record);
		const schedulePinRelease = this.createProcessTreePinReleaser(record);

		child.once("close", (code, signal) => {
			record.exit_code = code;
			record.signal = signal;
			record.status = "exited";
			for (const listener of this.naturalExitListeners) listener();
			schedulePinRelease();
		});
		child.once("error", () => {
			record.status = "failed";
			record.exit_code = null;
			record.signal = null;
			if (!this.closedChildren.has(child)) record.spill?.markIncomplete();
			record.spill?.close();
			schedulePinRelease();
			if (!this.processTreeMayBeAlive(child)) {
				this.processes.delete(record.process_ref);
			}
		});

		const readinessWait = this.waitForReadiness(record, readiness, spawned.readinessOutput);
		const cancellationWait = waitForShellCancellation(options.cancellation);
		const readinessOrCancellation = cancellationWait
			? await Promise.race([
					readinessWait.then((result) => ({
						kind: "readiness" as const,
						result,
					})),
					cancellationWait.then((reason) => ({
						kind: "cancellation" as const,
						reason,
					})),
				])
			: { kind: "readiness" as const, result: await readinessWait };
		if (readinessOrCancellation.kind === "cancellation") {
			const stopResult = await this.stop(record.process_ref);
			return this.resultFromSnapshots({
				input,
				mode: "background",
				status: "failed",
				processRef: record.process_ref,
				startedAt,
				exitCode: stopResult.exit_code,
				signal: stopResult.signal,
				stdout: stopResult.stdout,
				stderr: stopResult.stderr,
				spill: stopResult.spill,
				timedOut: false,
				readiness: shellCancellationReadinessResult(
					readiness,
					readinessOrCancellation.reason,
				),
				error: shellCancellationError(readinessOrCancellation.reason),
			});
		}
		const readinessResult = readinessOrCancellation.result;
		if (readinessResult.status !== "ready") {
			const stopResult = await this.stop(record.process_ref);
			return this.resultFromSnapshots({
				input,
				mode: "background",
				status: "failed",
				processRef: record.process_ref,
				startedAt,
				exitCode: stopResult.exit_code,
				signal: stopResult.signal,
				stdout: stopResult.stdout,
				stderr: stopResult.stderr,
				spill: stopResult.spill,
				timedOut: readinessResult.status === "timeout",
				readiness: readinessResult,
				error: {
					code:
						readinessResult.status === "timeout"
							? "shell_readiness_timeout"
							: "shell_readiness_failed",
					message: readinessResult.message ?? "Shell readiness failed.",
					retryable: false,
				},
			});
		}

		record.status = "ready";
		const stdoutSnapshot = stdout.snapshot();
		const stderrSnapshot = stderr.snapshot();
		return this.resultFromSnapshots({
			input,
			mode: "background",
			status: "ready",
			processRef: record.process_ref,
			startedAt,
			exitCode: record.exit_code,
			signal: record.signal,
			stdout: stdoutSnapshot,
			stderr: stderrSnapshot,
			spill: spawned.spillSnapshot(),
			timedOut: false,
			readiness: readinessResult,
		});
	}

	async stop(
		processRef: string,
		signal: NodeJS.Signals = "SIGTERM",
	): Promise<ShellSupervisorStopResult> {
		const record = this.processes.get(processRef);
		if (!record) {
			return {
				process_ref: processRef,
				found: false,
				status: "not_found",
				stop_signal: signal,
				escalated: false,
				exit_code: null,
				signal: null,
				stdout: emptySnapshot(),
				stderr: emptySnapshot(),
				duration_ms: 0,
			};
		}

		const alreadyClosed = this.childIsClosed(record.child);
		let escalated = false;
		// The gentle signal goes to the whole owned group, even when its shell already exited.
		if (!alreadyClosed || this.processTreeMayBeAlive(record.child)) {
			this.terminateChild(record.child, signal);
		}
		await this.waitForGroupExit(record.child, this.killGraceMs);
		if (this.processTreeMayBeAlive(record.child)) {
			escalated = true;
			this.terminateChild(record.child, "SIGKILL");
			await this.waitForClose(record.child, this.killGraceMs);
			// The shell may have exited long before; the kernel removes the rest of the group some time after SIGKILL is sent.
			await this.waitForProcessTreeExit(record.child, this.killGraceMs);
		}
		const observedExit = this.childIsClosed(record.child) || record.status === "exited";
		const killFailed = (escalated && this.processTreeMayBeAlive(record.child))
			|| (record.foregroundUnconfirmed === true && !observedExit);
		if (!killFailed) {
			if (record.foregroundUnconfirmed) {
				record.child.stdin.destroy();
				record.child.stdout.destroy();
				record.child.stderr.destroy();
			}
			if (!this.closedChildren.has(record.child)) {
				record.spill?.markIncomplete();
			}
			record.spill?.close();
			if (!this.processTreeMayBeAlive(record.child)) {
				record.stopPinWatch?.();
				record.releasePin?.();
			}
			this.processes.delete(processRef);
			this.terminalStops.add(processRef);
		}
		const exitCode = record.exit_code ?? record.child.exitCode;
		const signalCode =
			escalated && !killFailed && !record.foregroundUnconfirmed
				? "SIGKILL"
				: (record.signal ?? record.child.signalCode);
		return {
			process_ref: processRef,
			found: true,
			status: killFailed
				? "kill_failed"
				: alreadyClosed
					? "exited"
					: escalated
						? "killed"
						: "stopped",
			stop_signal: signal,
			escalated,
			exit_code: exitCode,
			signal: signalCode,
			...snapshottedOutput(record),
			duration_ms: this.now() - record.startedAt,
		};
	}

	hasTerminalStopReceipt(processRef: string): boolean {
		return this.terminalStops.has(processRef) && !this.processes.has(processRef);
	}

	snapshot(processRef: string): ManagedShellProcessSnapshot | undefined {
		const record = this.processes.get(processRef);
		if (!record) return undefined;
		return {
			process_ref: record.process_ref,
			command: record.input.command,
			cwd: record.input.cwd,
			shell: record.input.shell,
			status: record.status,
			exit_code: record.exit_code,
			signal: record.signal,
			...snapshottedOutput(record),
			duration_ms: this.now() - record.startedAt,
		};
	}

	/** Every process_ref this supervisor still holds, whatever its status: exactly those snapshot() answers for. */
	listHeldProcessRefs(): string[] {
		return [...this.processes.keys()];
	}

	listExitedProcesses(): ManagedShellProcessSnapshot[] {
		const snapshots: ManagedShellProcessSnapshot[] = [];
		for (const record of this.processes.values()) {
			if (record.foregroundUnconfirmed) continue;
			if (record.status !== "exited") continue;
			snapshots.push({
				process_ref: record.process_ref,
				command: record.input.command,
				cwd: record.input.cwd,
				shell: record.input.shell,
				status: record.status,
				exit_code: record.exit_code,
				signal: record.signal,
				...snapshottedOutput(record),
				duration_ms: this.now() - record.startedAt,
			});
		}
		return snapshots;
	}

	forgetExitedProcess(processRef: string): boolean {
		const record = this.processes.get(processRef);
		if (!record || record.status !== "exited") return false;
		return this.processes.delete(processRef);
	}

	private async spawnShell(
		input: ShellExecInput,
		startedAt: number,
		processRef?: string,
		checkpoint?: ShellProcessCheckpoint,
		spillOptions?: ShellOutputSpillOptions,
		acquireBackgroundPin?: () => () => void,
	): Promise<
		| {
				ok: true;
				child: ChildProcessWithoutNullStreams;
				stdout: ShellOutputBuffer;
				stderr: ShellOutputBuffer;
				output: ShellModelOutputBuffer;
				spill?: ShellOutputSpillWriter;
				markSpillIncomplete(): void;
				closeSpill(): void;
				spillSnapshot(): ShellOutputSpillSnapshot | undefined;
				readinessOutput?: { stdout: ShellOutputBuffer; stderr: ShellOutputBuffer };
				console: ShellOutputRouter["console"];
				discardOutput(): void;
		  }
		| { ok: false; result: ShellSupervisorResult }
	> {
		let stdout = checkpoint ? ShellOutputBuffer.fromCheckpoint(checkpoint.stdout) : new ShellOutputBuffer(input.output_limit.max_stdout_bytes);
		let stderr = checkpoint ? ShellOutputBuffer.fromCheckpoint(checkpoint.stderr) : new ShellOutputBuffer(input.output_limit.max_stderr_bytes);
		const readinessOutput = checkpoint ? { stdout: new ShellOutputBuffer(input.output_limit.max_stdout_bytes), stderr: new ShellOutputBuffer(input.output_limit.max_stderr_bytes) } : undefined;
		// What the model reads: both streams in the order they arrived, head and tail kept,
		// without color codes.
		let output = checkpoint?.output ? ShellModelOutputBuffer.fromCheckpoint(checkpoint.output) : new ShellModelOutputBuffer(SHELL_MODEL_OUTPUT_BYTES, input.output_limit);
		let spill = spillOptions
			? new ShellOutputSpillWriter({
					spillDir: spillOptions.spillDir,
					fileId: spillOptions.fileId,
					maxModelBytes: SHELL_MODEL_OUTPUT_BYTES,
					outputLimit: input.output_limit,
					maxSpillBytes: spillOptions.maxSpillBytes,
					verifySpillDir: spillOptions.verifySpillDir,
				})
			: undefined;
		let router = new ShellOutputRouter({
			processRef,
			checkpoint: checkpoint?.console,
			sink: this.outputChunkSink,
			plain: (stream, text) => {
				readinessOutput?.[stream].push(text);
				(stream === "stdout" ? stdout : stderr).push(text);
				output.push(stream, text);
			},
		});
		// A foreground run's ref only names its live console; observers see managed processes only.
		const managedProcessRef = input.mode === "background" ? processRef : undefined;
		let preparedSpawn: ProcessSupervisorPreparedSpawn | undefined;
		const managedEnv = extractManagedShellEnv(input.env);
		try {
			preparedSpawn = this.spawnObserver?.prepareSpawn({
				mode: input.mode,
				process_ref: managedProcessRef ?? null,
				command: input.command,
				cwd: input.cwd,
				...(managedEnv ? { managed_env: managedEnv } : {}),
			});
		} catch {
			return {
				ok: false,
				result: this.failedWithoutSpawn(
					input,
					input.mode,
					OBSERVER_PREPARE_FAILED_CODE,
					OBSERVER_PREPARE_FAILED_MESSAGE,
					undefined,
					startedAt,
				),
			};
		}
		let child: ChildProcessWithoutNullStreams;
		try {
			const environment = Object.fromEntries(Object.entries(preparedSpawn
				? { ...preparedSpawn.environment, ...SHELL_COLOR_ENVIRONMENT }
				: { ...process.env, ...SHELL_COLOR_ENVIRONMENT, ...input.env }).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
			if (checkpoint && JSON.stringify(Object.entries(environment).sort()) !== JSON.stringify(Object.entries(checkpoint.environment).sort()))
				throw new Error("Checkpoint Shell environment differs from the freshly granted environment.");
			child = spawn(input.command, {
				cwd: input.cwd,
				env: environment,
				shell: input.shell ?? true,
				detached: process.platform !== "win32",
				windowsHide: true,
			});
			this.checkpointEnvironments.set(child, environment);
		} catch (error) {
			return {
				ok: false,
				result: this.failedWithoutSpawn(
					input,
					input.mode,
					"shell_spawn_failed",
					error instanceof Error
						? error.message
						: "Shell process failed to spawn.",
					undefined,
					startedAt,
				),
			};
		}
		child.on("error", () => undefined);
		child.stdin.on("error", () => undefined);
		child.stdout.on("error", () => undefined);
		child.stderr.on("error", () => undefined);
		let childIoAttached = false;
		const onStdout = (chunk: Buffer | string) => {
			const raw = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			spill?.pushBytes("stdout", raw);
			router.push("stdout", raw);
		};
		const onStderr = (chunk: Buffer | string) => {
			const raw = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			spill?.pushBytes("stderr", raw);
			router.push("stderr", raw);
		};
		const flushOutput = () => {
			router.flush();
			spill?.close();
			if (!processRef) return;
			try { this.consoleOutputSink?.({ process_ref: processRef, console: router.console.state() }); }
			catch { /* Console persistence must not change the command's result. */ }
		};
		const onOutputClose = () => {
			this.closedChildren.add(child);
			flushOutput();
		};
		const attachChildIo = () => {
			if (childIoAttached) return;
			childIoAttached = true;
			child.stdout.on("data", onStdout);
			child.stderr.on("data", onStderr);
			child.once("close", onOutputClose);
			if (input.stdin_text !== undefined) {
				child.stdin.end(input.stdin_text);
			} else {
				child.stdin.end();
			}
		};

		if (preparedSpawn && child.pid === undefined) {
			return {
				ok: false,
				result: this.failedWithoutSpawn(
					input,
					input.mode,
					"shell_spawn_failed",
					"Shell process observer could not identify the spawned child.",
					undefined,
					startedAt,
				),
			};
		}

		if (preparedSpawn && child.pid !== undefined) {
			let observerStopProcessRef = managedProcessRef;
			const control: ProcessSupervisorObservedChild = Object.freeze({
				pid: child.pid,
				process_group_id: process.platform === "win32" ? null : child.pid,
				process_ref: managedProcessRef ?? null,
				stop: () => this.stopObservedChild(child, observerStopProcessRef),
				isTreeAlive: () => this.processTreeMayBeAlive(child),
			});
			let observerExitPublished = false;
			const publishObserverExit = () => {
				if (observerExitPublished) return;
				observerExitPublished = true;
				try {
					preparedSpawn.exited?.(control);
				} catch {
					// Observer exit publication must not change shell process behavior.
				}
			};
			child.once("close", publishObserverExit);
			child.once("error", publishObserverExit);
			try {
				preparedSpawn.spawned(control);
			} catch {
				attachChildIo();
				const retained = this.retainObserverCleanupProcess({
					input,
					child,
					stdout,
					stderr,
					console: router.console,
					spill,
					acquireBackgroundPin,
					startedAt,
				});
				observerStopProcessRef = retained.process_ref;
				try {
					await this.stopObservedChild(child, retained.process_ref);
				} catch {
					// Group liveness below decides whether exact ownership must be retained.
				}
				if (this.processTreeMayBeAlive(child)) {
					return {
						ok: false,
						result: {
							...this.failedWithoutSpawn(
								input,
								input.mode,
								OBSERVER_CLEANUP_FAILED_CODE,
								OBSERVER_CLEANUP_FAILED_MESSAGE,
								undefined,
								startedAt,
							),
							process_ref: retained.process_ref,
						},
					};
				}
				retained.stopPinWatch?.();
				retained.spill?.close();
				retained.releasePin?.();
				if (this.processes.get(retained.process_ref)?.child === child) {
					this.processes.delete(retained.process_ref);
				}
				return {
					ok: false,
					result: this.failedWithoutSpawn(
						input,
						input.mode,
						OBSERVER_REGISTRATION_FAILED_CODE,
						OBSERVER_REGISTRATION_FAILED_MESSAGE,
						undefined,
						startedAt,
					),
				};
			}
		}

		attachChildIo();

		return {
			ok: true, child,
			readinessOutput,
			get stdout() { return stdout; }, get stderr() { return stderr; },
			get output() { return output; }, get console() { return router.console; },
			get spill() { return spill; },
			markSpillIncomplete() { spill?.markIncomplete(); },
			closeSpill() { spill?.close(); },
			spillSnapshot() { return spill?.snapshot(); },
			discardOutput() {
				flushOutput();
				child.stdout.off("data", onStdout); child.stderr.off("data", onStderr);
				child.off("close", onOutputClose);
				stdout = new ShellOutputBuffer(0); stderr = new ShellOutputBuffer(0);
				output = new ShellModelOutputBuffer(0, { max_stdout_bytes: 0, max_stderr_bytes: 0 });
				spill = undefined;
				router = new ShellOutputRouter({ consoleBytes: 0, plain: () => undefined });
				child.stdout.resume(); child.stderr.resume();
			},
		};
	}

	private async waitForReadiness(
		record: ManagedProcessRecord,
		readiness: Extract<ParsedReadiness, { ok: true }>,
		freshOutput: { stdout: ShellOutputBuffer; stderr: ShellOutputBuffer } = record,
	): Promise<ShellReadinessResult> {
		if (readiness.kind === "process_started") {
			return new Promise((resolve) => {
				let settled = false;
				const settle = (result: ShellReadinessResult) => {
					if (settled) return;
					settled = true;
					record.child.off("error", onError);
					record.child.off("close", onClose);
					resolve(result);
				};
				const onError = (error: Error) =>
					settle({
						kind: "process_started",
						status: "failed",
						message: error.message,
					});
				const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
					settle({
						kind: "process_started",
						status: "failed",
						message: `Shell process exited before readiness (code ${code ?? "null"}, signal ${signal ?? "null"}).`,
					});
				record.child.once("error", onError);
				record.child.once("close", onClose);
				setImmediate(() =>
					settle({ kind: "process_started", status: "ready" }),
				);
			});
		}

		if (readiness.kind === "port_open") {
			return this.waitForPortOpen(record, readiness);
		}

		if (readiness.kind === "http_get") {
			return this.waitForHttpGet(record, readiness);
		}

		const timeoutMs = readiness.timeout_ms ?? this.defaultReadinessTimeoutMs;
		const stream =
			readiness.kind === "stdout_regex" ? freshOutput.stdout : freshOutput.stderr;
		let regex: RegExp;
		try {
			// Process output is line-delimited. Multiline anchors let an exact
			// readiness marker match the emitted line without requiring the process
			// to omit its normal trailing newline.
			regex = new RegExp(readiness.pattern, "m");
		} catch (error) {
			return {
				kind: readiness.kind,
				status: "failed",
				message:
					error instanceof Error
						? error.message
						: "Readiness regex could not be compiled.",
			};
		}

		return new Promise((resolve) => {
			let settled = false;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			const emitter =
				readiness.kind === "stdout_regex"
					? record.child.stdout
					: record.child.stderr;
			const settle = (result: ShellReadinessResult) => {
				if (settled) return;
				settled = true;
				if (timeout) clearTimeout(timeout);
				emitter.off("data", onData);
				record.child.off("close", onClose);
				record.child.off("error", onError);
				resolve(result);
			};
			const check = () => {
				const text = stream.snapshot().text;
				const match = regex.exec(text);
				if (match) {
					settle({
						kind: readiness.kind,
						status: "ready",
						matched: match[0],
						timeout_ms: timeoutMs,
					});
				}
			};
			const onData = () => check();
			const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
				settle({
					kind: readiness.kind,
					status: "failed",
					timeout_ms: timeoutMs,
					message: `Shell process exited before readiness (code ${code ?? "null"}, signal ${signal ?? "null"}).`,
				});
			const onError = (error: Error) =>
				settle({
					kind: readiness.kind,
					status: "failed",
					timeout_ms: timeoutMs,
					message: error.message,
				});

			emitter.on("data", onData);
			record.child.once("close", onClose);
			record.child.once("error", onError);
			timeout = setTimeout(
				() =>
					settle({
						kind: readiness.kind,
						status: "timeout",
						timeout_ms: timeoutMs,
						message: `Shell readiness ${readiness.kind} timed out after ${timeoutMs}ms.`,
					}),
				timeoutMs,
			);
			check();
		});
	}

	private waitForPortOpen(
		record: ManagedProcessRecord,
		readiness: Extract<ParsedReadiness, { ok: true; kind: "port_open" }>,
	): Promise<ShellReadinessResult> {
		const timeoutMs = readiness.timeout_ms ?? this.defaultReadinessTimeoutMs;
		const probeTimeoutMs = Math.min(
			READINESS_PROBE_ATTEMPT_TIMEOUT_MS,
			timeoutMs,
		);

		return new Promise((resolve) => {
			let settled = false;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			let interval: ReturnType<typeof setInterval> | undefined;
			let activeSocket: Socket | undefined;

			const settle = (result: ShellReadinessResult) => {
				if (settled) return;
				settled = true;
				if (timeout) clearTimeout(timeout);
				if (interval) clearInterval(interval);
				if (activeSocket) {
					activeSocket.destroy();
					activeSocket = undefined;
				}
				record.child.off("close", onClose);
				record.child.off("error", onError);
				resolve(result);
			};
			const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
				settle({
					kind: "port_open",
					status: "failed",
					host: readiness.host,
					port: readiness.port,
					timeout_ms: timeoutMs,
					message: `Shell process exited before readiness (code ${code ?? "null"}, signal ${signal ?? "null"}).`,
				});
			const onError = (error: Error) =>
				settle({
					kind: "port_open",
					status: "failed",
					host: readiness.host,
					port: readiness.port,
					timeout_ms: timeoutMs,
					message: error.message,
				});
			const probe = () => {
				if (settled || activeSocket) return;
				const socket = createConnection({
					host: readiness.host,
					port: readiness.port,
				});
				activeSocket = socket;
				socket.unref();
				const cleanup = () => {
					socket.removeAllListeners();
					socket.destroy();
					if (activeSocket === socket) activeSocket = undefined;
				};
				socket.setTimeout(probeTimeoutMs);
				socket.once("connect", () => {
					cleanup();
					settle({
						kind: "port_open",
						status: "ready",
						host: readiness.host,
						port: readiness.port,
						timeout_ms: timeoutMs,
					});
				});
				socket.once("timeout", cleanup);
				socket.once("error", cleanup);
			};

			record.child.once("close", onClose);
			record.child.once("error", onError);
			timeout = setTimeout(
				() =>
					settle({
						kind: "port_open",
						status: "timeout",
						host: readiness.host,
						port: readiness.port,
						timeout_ms: timeoutMs,
						message: `Shell readiness port_open timed out after ${timeoutMs}ms.`,
					}),
				timeoutMs,
			);
			interval = setInterval(probe, READINESS_PROBE_INTERVAL_MS);
			probe();
		});
	}

	private waitForHttpGet(
		record: ManagedProcessRecord,
		readiness: Extract<ParsedReadiness, { ok: true; kind: "http_get" }>,
	): Promise<ShellReadinessResult> {
		const timeoutMs = readiness.timeout_ms ?? this.defaultReadinessTimeoutMs;
		const probeTimeoutMs = Math.min(
			READINESS_PROBE_ATTEMPT_TIMEOUT_MS,
			timeoutMs,
		);

		return new Promise((resolve) => {
			let settled = false;
			let inFlight = false;
			let lastStatusCode: number | undefined;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			let interval: ReturnType<typeof setInterval> | undefined;
			let activeAbort: AbortController | undefined;

			const settle = (result: ShellReadinessResult) => {
				if (settled) return;
				settled = true;
				if (timeout) clearTimeout(timeout);
				if (interval) clearInterval(interval);
				if (activeAbort) {
					activeAbort.abort();
					activeAbort = undefined;
				}
				record.child.off("close", onClose);
				record.child.off("error", onError);
				resolve(result);
			};
			const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
				settle({
					kind: "http_get",
					status: "failed",
					url: readiness.url,
					expected_status: readiness.expected_status,
					status_code: lastStatusCode,
					timeout_ms: timeoutMs,
					message: `Shell process exited before readiness (code ${code ?? "null"}, signal ${signal ?? "null"}).`,
				});
			const onError = (error: Error) =>
				settle({
					kind: "http_get",
					status: "failed",
					url: readiness.url,
					expected_status: readiness.expected_status,
					status_code: lastStatusCode,
					timeout_ms: timeoutMs,
					message: error.message,
				});
			const probe = async () => {
				if (settled || inFlight) return;
				inFlight = true;
				const abort = new AbortController();
				activeAbort = abort;
				const attemptTimeout = setTimeout(() => abort.abort(), probeTimeoutMs);
				try {
					const response = await fetch(readiness.url, {
						method: "GET",
						signal: abort.signal,
					});
					lastStatusCode = response.status;
					if (response.body) {
						await response.body.cancel().catch(() => undefined);
					}
					if (response.status === readiness.expected_status) {
						settle({
							kind: "http_get",
							status: "ready",
							url: readiness.url,
							expected_status: readiness.expected_status,
							status_code: response.status,
							timeout_ms: timeoutMs,
						});
					}
				} catch {
					// Keep polling until timeout or process exit.
				} finally {
					clearTimeout(attemptTimeout);
					if (activeAbort === abort) activeAbort = undefined;
					inFlight = false;
				}
			};

			record.child.once("close", onClose);
			record.child.once("error", onError);
			timeout = setTimeout(
				() =>
					settle({
						kind: "http_get",
						status: "timeout",
						url: readiness.url,
						expected_status: readiness.expected_status,
						status_code: lastStatusCode,
						timeout_ms: timeoutMs,
						message: `Shell readiness http_get timed out after ${timeoutMs}ms.`,
					}),
				timeoutMs,
			);
			interval = setInterval(probe, READINESS_PROBE_INTERVAL_MS);
			void probe();
		});
	}

	private failedWithoutSpawn(
		input: ShellExecInput,
		mode: ShellExecInput["mode"],
		code: string,
		message: string,
		readiness?: ShellReadinessResult,
		startedAt = this.now(),
	): ShellSupervisorResult {
		return this.resultFromSnapshots({
			input,
			mode,
			status: "failed",
			startedAt,
			exitCode: null,
			signal: null,
			stdout: emptySnapshot(),
			stderr: emptySnapshot(),
			timedOut: false,
			readiness,
			error: { code, message, retryable: false },
		});
	}

	private resultFromSnapshots(input: {
		input: ShellExecInput;
		mode: ShellExecInput["mode"];
		status: ShellSupervisorStatus;
		processRef?: string;
		startedAt: number;
		exitCode: number | null;
		signal: NodeJS.Signals | string | null;
		stdout: ShellOutputSnapshot;
		stderr: ShellOutputSnapshot;
		output?: ShellOutputSnapshot;
		spill?: ShellOutputSpillSnapshot;
		timedOut: boolean;
		readiness?: ShellReadinessResult;
		error?: ShellSupervisorResult["error"];
	}): ShellSupervisorResult {
		return {
			mode: input.mode,
			command: input.input.command,
			cwd: input.input.cwd,
			shell: input.input.shell,
			process_ref: input.processRef,
			status: input.status,
			exit_code: input.exitCode,
			signal: input.signal,
			stdout: input.stdout,
			stderr: input.stderr,
			...(input.output ? { output: input.output } : {}),
			...(input.spill ? { spill: input.spill } : {}),
			timed_out: input.timedOut,
			duration_ms: this.now() - input.startedAt,
			readiness: input.readiness,
			error: input.error,
		};
	}

	private terminateChild(
		child: ChildProcessWithoutNullStreams,
		signal: NodeJS.Signals,
	): void {
		if (child.pid === undefined) return;
		try {
			if (process.platform !== "win32") {
				process.kill(-child.pid, signal);
				return;
			}
		} catch {
			// Fall back to killing the child process when group termination is unavailable.
		}
		try {
			child.kill(signal);
		} catch {
			// Process may already be gone.
		}
	}

	private waitForClose(
		child: ChildProcessWithoutNullStreams,
		timeoutMs: number,
	): Promise<void> {
		if (this.closedChildren.has(child)) return Promise.resolve();
		return new Promise((resolve) => {
			const timeout = setTimeout(() => {
				child.off("close", onClose);
				resolve();
			}, timeoutMs);
			const onClose = () => {
				clearTimeout(timeout);
				resolve();
			};
			child.once("close", onClose);
		});
	}

	private async stopObservedChild(
		child: ChildProcessWithoutNullStreams,
		processRef: string | undefined,
	): Promise<void> {
		if (processRef && this.processes.has(processRef)) {
			const result = await this.stop(processRef);
			if (result.status === "kill_failed") {
				await this.waitForProcessTreeExit(child, this.killGraceMs);
				if (this.processTreeMayBeAlive(child)) {
					throw new Error("Observed shell process group could not be stopped.");
				}
			}
			const retained = this.processes.get(processRef);
			if (retained?.child === child && !this.processTreeMayBeAlive(child)) {
				this.processes.delete(processRef);
			}
			return;
		}
		if (!this.processTreeMayBeAlive(child)) return;
		this.terminateChild(child, "SIGTERM");
		await this.waitForGroupExit(child, this.killGraceMs);
		if (this.processTreeMayBeAlive(child)) {
			this.terminateChild(child, "SIGKILL");
			await this.waitForClose(child, this.killGraceMs);
			await this.waitForProcessTreeExit(child, this.killGraceMs);
		}
		if (this.processTreeMayBeAlive(child)) {
			throw new Error("Observed shell process group could not be stopped.");
		}
	}

	private retainObserverCleanupProcess(input: {
		input: ShellExecInput;
		child: ChildProcessWithoutNullStreams;
		stdout: ShellOutputBuffer;
		stderr: ShellOutputBuffer;
		console: ShellOutputRouter["console"];
		spill?: ShellOutputSpillWriter;
		acquireBackgroundPin?: () => () => void;
		startedAt: number;
	}): ManagedProcessRecord {
		const processRef = this.nextObserverCleanupProcessRef(input.child.pid);
		const releasePin = onceCallback(input.acquireBackgroundPin?.());
		const record: ManagedProcessRecord = {
			process_ref: processRef,
			input: input.input,
			child: input.child,
			stdout: input.stdout,
			stderr: input.stderr,
			console: input.console,
			spill: input.spill,
			releasePin,
			startedAt: input.startedAt,
			status: this.childIsClosed(input.child) ? "exited" : "running",
			exit_code: input.child.exitCode,
			signal: input.child.signalCode,
		};
		this.terminalStops.delete(processRef);
		this.processes.set(processRef, record);
		const schedulePinRelease = this.createProcessTreePinReleaser(record);
		input.child.once("close", (code, signal) => {
			record.exit_code = code;
			record.signal = signal;
			record.status = "exited";
			schedulePinRelease();
		});
		input.child.once("error", () => {
			record.status = "failed";
			record.exit_code = null;
			record.signal = null;
			if (!this.closedChildren.has(input.child)) record.spill?.markIncomplete();
			record.spill?.close();
			schedulePinRelease();
		});
		if (this.closedChildren.has(input.child)) schedulePinRelease();
		return record;
	}

	/**
	 * Releases a managed process's scratch pin only once the entire owned process group
	 * has exited, not merely when the shell leader closes its pipes.
	 */
	private createProcessTreePinReleaser(record: ManagedProcessRecord): () => void {
		let stopWatch: (() => void) | undefined;
		record.stopPinWatch = () => {
			stopWatch?.();
			stopWatch = undefined;
		};
		const finish = () => {
			stopWatch = undefined;
			record.releasePin?.();
			if (record.foregroundUnconfirmed && this.processes.get(record.process_ref) === record) {
				this.processes.delete(record.process_ref);
				this.terminalStops.add(record.process_ref);
			}
		};
		return () => {
			if (stopWatch) return;
			stopWatch = this.watchProcessTreeExit(record.child, finish);
		};
	}

	private watchProcessTreeExit(
		child: ChildProcessWithoutNullStreams,
		onExited: () => void,
	): (() => void) | undefined {
		if (!this.processTreeMayBeAlive(child)) {
			onExited();
			return undefined;
		}
		const pollTimer = setInterval(() => {
			if (this.processTreeMayBeAlive(child)) return;
			clearInterval(pollTimer);
			onExited();
		}, 25);
		pollTimer.unref?.();
		return () => clearInterval(pollTimer);
	}

	private nextObserverCleanupProcessRef(pid: number | undefined): string {
		const base = `observer_cleanup_${pid ?? "unknown"}`;
		let candidate = base;
		let collision = 1;
		while (this.processes.has(candidate)) {
			candidate = `${base}_${collision}`;
			collision += 1;
		}
		return candidate;
	}

	/** Waits up to one grace period for the shell and every other member of its process group to exit. */
	private async waitForGroupExit(
		child: ChildProcessWithoutNullStreams,
		timeoutMs: number,
	): Promise<void> {
		const deadline = Date.now() + Math.max(0, timeoutMs);
		await this.waitForClose(child, timeoutMs);
		await this.waitForProcessTreeExit(child, deadline - Date.now());
	}

	private async waitForProcessTreeExit(
		child: ChildProcessWithoutNullStreams,
		timeoutMs: number,
	): Promise<void> {
		const deadline = Date.now() + Math.max(0, timeoutMs);
		while (this.processTreeMayBeAlive(child) && Date.now() < deadline) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}
	}

	private childIsClosed(child: ChildProcessWithoutNullStreams): boolean {
		return child.exitCode !== null || child.signalCode !== null;
	}

	private processTreeMayBeAlive(
		child: ChildProcessWithoutNullStreams,
	): boolean {
		if (child.pid === undefined) return !this.childIsClosed(child);
		if (process.platform !== "win32") {
			try {
				process.kill(-child.pid, 0);
				return true;
			} catch (error) {
				const code =
					typeof error === "object" && error && "code" in error
						? (error as { code?: string }).code
						: undefined;
				return code !== "ESRCH";
			}
		}
		return !this.childIsClosed(child);
	}
}

function emptySnapshot(): ShellOutputSnapshot {
	return { text: "", bytes: 0, truncated: false };
}

function snapshottedOutput(record: ManagedProcessRecord): {
	stdout: ShellOutputSnapshot;
	stderr: ShellOutputSnapshot;
	spill?: ShellOutputSpillSnapshot;
} {
	const spill = record.spill?.snapshot();
	return {
		stdout: record.stdout.snapshot(),
		stderr: record.stderr.snapshot(),
		...(spill ? { spill } : {}),
	};
}

function onceCallback(fn?: () => void): () => void {
	let called = false;
	return () => {
		if (called) return;
		called = true;
		fn?.();
	};
}

type ShellStopReason = "timeout" | ShellCancellationReason;

function shellCancellationReason(
	cancellation: ShellCancellationSignal | undefined,
): ShellCancellationReason | undefined {
	if (!cancellation?.aborted) return undefined;
	return cancellation.reason ?? "cancelled";
}

function waitForShellCancellation(
	cancellation: ShellCancellationSignal | undefined,
): Promise<ShellCancellationReason> | undefined {
	const reason = shellCancellationReason(cancellation);
	if (reason) return Promise.resolve(reason);
	if (!cancellation?.onAbort) return undefined;
	return new Promise((resolve) => cancellation.onAbort?.(resolve));
}

function shellCancellationError(reason: ShellCancellationReason): {
	code: string;
	message: string;
	retryable: false;
} {
	const interrupted = reason === "interrupted";
	return {
		code: interrupted ? "tool_interrupted" : "tool_cancelled",
		message: interrupted
			? "Shell command interrupted."
			: "Shell command cancelled.",
		retryable: false,
	};
}

function shellCancellationReadinessResult(
	readiness: Extract<ParsedReadiness, { ok: true }>,
	reason: ShellCancellationReason,
): ShellReadinessResult {
	const result: ShellReadinessResult = {
		kind: readiness.kind,
		status: "failed",
		message:
			reason === "interrupted"
				? "Shell command interrupted before readiness."
				: "Shell command cancelled before readiness.",
	};
	if ("timeout_ms" in readiness && readiness.timeout_ms !== undefined) {
		result.timeout_ms = readiness.timeout_ms;
	}
	if (readiness.kind === "port_open") {
		result.host = readiness.host;
		result.port = readiness.port;
	}
	if (readiness.kind === "http_get") {
		result.url = readiness.url;
		result.expected_status = readiness.expected_status;
	}
	return result;
}
