import { describe, expect, it } from "vitest";

import { ShellProcessSupervisor } from "../../../../../tools";
import { nodeCommand, waitForCondition } from "../../../../support/harnesses/toolsHarness";

describe("tools ProcessSupervisor lifecycle behavior", () => {
	it("preserves ordinary no-observer command, environment merge, output, and exit behavior", async () => {
		const supervisor = new ShellProcessSupervisor();
		const result = await supervisor.runForeground({
			command: nodeCommand(
				"process.stdout.write(`${process.env.RESOURCE_001_INPUT ?? 'missing'}:${process.env.PATH ? 'path' : 'no-path'}`);",
			),
			env: { RESOURCE_001_INPUT: "ordinary" },
			mode: "foreground",
			output_limit: {
				max_stdout_bytes: 1024,
				max_stderr_bytes: 1024,
			},
		});

		expect(result).toMatchObject({
			mode: "foreground",
			status: "exited",
			exit_code: 0,
			signal: null,
			stdout: { text: "ordinary:path", truncated: false },
			stderr: { text: "", truncated: false },
			timed_out: false,
		});
		expect(result.command).toContain("RESOURCE_001_INPUT");
	});

	it("preserves no-scope foreground and async command, environment, output, exit, and ownership behavior", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
			killGraceMs: 50,
		});
		const foreground = await supervisor.runForeground({
			command: nodeCommand(
				"process.stdout.write(`${process.env.RESOURCE_001_MODE}:${process.env.PATH ? 'path' : 'no-path'}`);",
			),
			env: { RESOURCE_001_MODE: "foreground" },
			mode: "foreground",
			output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
		});
		const processRef = "resource_001_no_scope_async";

		try {
			const asynchronous = await supervisor.startAsync(
				{
					command: nodeCommand(
						"process.stdout.write(`${process.env.RESOURCE_001_MODE}:${process.env.PATH ? 'path' : 'no-path'}:ready\\n`); setInterval(() => undefined, 1000);",
					),
					env: { RESOURCE_001_MODE: "async" },
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "async:path:ready",
						timeout_ms: 1000,
					},
					output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
				},
				{ processRef },
			);

			expect(foreground).toMatchObject({
				mode: "foreground",
				status: "exited",
				exit_code: 0,
				signal: null,
				stdout: { text: "foreground:path", truncated: false },
				stderr: { text: "", truncated: false },
				timed_out: false,
			});
			expect(asynchronous).toMatchObject({
				mode: "background",
				process_ref: processRef,
				status: "ready",
				stdout: { text: "async:path:ready\n", truncated: false },
				stderr: { text: "", truncated: false },
				timed_out: false,
			});
			expect(supervisor.snapshot(processRef)).toMatchObject({
				process_ref: processRef,
				status: "ready",
				command: asynchronous.command,
			});
			await expect(supervisor.stop(processRef)).resolves.toMatchObject({
				process_ref: processRef,
				found: true,
				status: expect.stringMatching(/^(stopped|killed|exited)$/),
			});
			expect(supervisor.snapshot(processRef)).toBeUndefined();
		} finally {
			if (supervisor.snapshot(processRef)) {
				await supervisor.stop(processRef).catch(() => undefined);
			}
		}
	});

	it("does not return from observer registration failure until the spawned process group is gone and exit is published once", async () => {
		let spawnedPid: number | undefined;
		const exitedPids: number[] = [];
		const supervisor = new ShellProcessSupervisor({
			killGraceMs: 50,
			spawnObserver: {
				prepareSpawn() {
					return {
						environment: Object.freeze({ PATH: "/usr/bin:/bin" }),
						spawned(control) {
							spawnedPid = control.pid;
							throw new Error("observer registration sentinel");
						},
						exited(control) {
							exitedPids.push(control.pid);
						},
					};
				},
			},
		});

		try {
			const result = await supervisor.runForeground({
				command: nodeCommand("setInterval(() => undefined, 1000);"),
				mode: "foreground",
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			});

			expect(result).toMatchObject({
				mode: "foreground",
				status: "failed",
				exit_code: null,
				signal: null,
				error: {
					code: "shell_observer_registration_failed",
					message: "Shell process observer failed to register the child.",
					retryable: false,
				},
			});
			expect(JSON.stringify(result)).not.toContain(
				"observer registration sentinel",
			);
			expect(spawnedPid).toEqual(expect.any(Number));
			expect(isProcessTreeAlive(spawnedPid)).toBe(false);
			expect(exitedPids).toEqual([spawnedPid]);
		} finally {
			if (isProcessTreeAlive(spawnedPid)) {
				try {
					process.kill(
						process.platform === "win32"
							? (spawnedPid ?? 0)
							: -(spawnedPid ?? 0),
						"SIGKILL",
					);
				} catch {
					// The group may exit between the liveness check and final cleanup.
				}
			}
			await waitForCondition(() => !isProcessTreeAlive(spawnedPid));
		}
	});

	it("retains exact supervisor ownership when observer registration cleanup cannot prove group exit", async () => {
		let spawnedPid: number | undefined;
		let retainedProcessRef: string | undefined;
		let observedControl:
			| Readonly<{
					process_ref: string | null;
					stop(): Promise<void>;
			  }>
			| undefined;
		const exitedPids: number[] = [];
		const terminationSignals: NodeJS.Signals[] = [];
		const supervisor = new ShellProcessSupervisor({
			killGraceMs: 15,
			spawnObserver: {
				prepareSpawn() {
					return {
						environment: Object.freeze({ PATH: "/usr/bin:/bin" }),
						spawned(control) {
							spawnedPid = control.pid;
							observedControl = control;
							throw new Error("private observer registration failure");
						},
						exited(control) {
							exitedPids.push(control.pid);
						},
					};
				},
			},
		});
		const internals = processSupervisorInternals(supervisor);
		const originalTerminate = internals.terminateChild.bind(supervisor);
		let suppressFirstTerm = true;
		let suppressFirstKill = true;
		internals.terminateChild = (child, signal) => {
			terminationSignals.push(signal);
			if (signal === "SIGTERM" && suppressFirstTerm) {
				suppressFirstTerm = false;
				return;
			}
			if (signal === "SIGKILL" && suppressFirstKill) {
				suppressFirstKill = false;
				return;
			}
			originalTerminate(child, signal);
		};

		try {
			const result = await supervisor.runForeground({
				command: nodeCommand("setInterval(() => undefined, 1000);"),
				mode: "foreground",
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			});
			retainedProcessRef = result.process_ref;

			expect(result).toMatchObject({
				mode: "foreground",
				status: "failed",
				process_ref: expect.stringMatching(/^observer_cleanup_[1-9][0-9]*$/),
				error: {
					code: "shell_observer_cleanup_failed",
					message:
						"Shell process observer cleanup failed; explicit process stop is required.",
					retryable: false,
				},
			});
			expect(result.error?.code).not.toBe("shell_spawn_failed");
			expect(terminationSignals).toEqual(["SIGTERM", "SIGKILL"]);
			expect(
				supervisor.snapshot(retainedProcessRef ?? "missing"),
			).toMatchObject({
				process_ref: retainedProcessRef,
			});
			expect(isProcessTreeAlive(spawnedPid)).toBe(true);
			expect(exitedPids).toEqual([]);

			const stopped = await supervisor.stop(retainedProcessRef ?? "missing");
			expect(stopped).toMatchObject({
				process_ref: retainedProcessRef,
				found: true,
				status: expect.stringMatching(/^(stopped|killed|exited)$/),
			});
			expect(terminationSignals).toEqual(["SIGTERM", "SIGKILL", "SIGTERM"]);
			expect(isProcessTreeAlive(spawnedPid)).toBe(false);
			expect(
				supervisor.snapshot(retainedProcessRef ?? "missing"),
			).toBeUndefined();
			await waitForCondition(() => exitedPids.length === 1);
			expect(exitedPids).toEqual([spawnedPid]);

			await observedControl?.stop();
			await expect(
				supervisor.stop(retainedProcessRef ?? "missing"),
			).resolves.toMatchObject({ found: false, status: "not_found" });
			expect(exitedPids).toEqual([spawnedPid]);
		} finally {
			internals.terminateChild = originalTerminate;
			await reapManagedProcess(
				supervisor,
				retainedProcessRef ?? "observer_registration_cleanup_fallback",
				spawnedPid,
			);
		}
	});

	it("uses fixed bounded public encodings for observer preparation and registration exceptions", async () => {
		const privatePrefix = "RESOURCE_001_PRIVATE_OBSERVER_SENTINEL";
		const privateSentinel = `${privatePrefix}:${"x".repeat(20_000)}`;
		let registrationPid: number | undefined;
		const registrationExitPids: number[] = [];
		const preparationSupervisor = new ShellProcessSupervisor({
			spawnObserver: {
				prepareSpawn() {
					throw new Error(privateSentinel);
				},
			},
		});
		const registrationSupervisor = new ShellProcessSupervisor({
			killGraceMs: 50,
			spawnObserver: {
				prepareSpawn() {
					return {
						environment: Object.freeze({ PATH: "/usr/bin:/bin" }),
						spawned(control) {
							registrationPid = control.pid;
							throw new Error(privateSentinel);
						},
						exited(control) {
							registrationExitPids.push(control.pid);
						},
					};
				},
			},
		});

		try {
			const input = {
				command: nodeCommand("setInterval(() => undefined, 1000);"),
				mode: "foreground" as const,
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			};
			const preparationResult =
				await preparationSupervisor.runForeground(input);
			const registrationResult =
				await registrationSupervisor.runForeground(input);

			expect(preparationResult.error).toEqual({
				code: "shell_observer_prepare_failed",
				message: "Shell process observer failed to prepare.",
				retryable: false,
			});
			expect(registrationResult.error).toEqual({
				code: "shell_observer_registration_failed",
				message: "Shell process observer failed to register the child.",
				retryable: false,
			});
			expect(
				Buffer.byteLength(preparationResult.error?.message ?? ""),
			).toBeLessThan(256);
			expect(
				Buffer.byteLength(registrationResult.error?.message ?? ""),
			).toBeLessThan(256);
			expect(JSON.stringify(preparationResult)).not.toContain(privatePrefix);
			expect(JSON.stringify(registrationResult)).not.toContain(privatePrefix);
			expect(registrationResult.process_ref).toBeUndefined();
			expect(registrationPid).toEqual(expect.any(Number));
			expect(isProcessTreeAlive(registrationPid)).toBe(false);
			expect(
				processSupervisorInternals(registrationSupervisor).processes.size,
			).toBe(0);
			expect(registrationExitPids).toEqual([registrationPid]);
		} finally {
			if (isProcessTreeAlive(registrationPid)) {
				try {
					process.kill(
						process.platform === "win32"
							? (registrationPid ?? 0)
							: -(registrationPid ?? 0),
						"SIGKILL",
					);
				} catch {
					// The group may exit between the liveness check and final cleanup.
				}
			}
			await waitForCondition(() => !isProcessTreeAlive(registrationPid));
		}
	});

	it("prepares an optional observer before spawn and registers the actual PID immediately after spawn", async () => {
		const events: string[] = [];
		let observedPid: number | undefined;
		const supervisor = new ShellProcessSupervisor({
			spawnObserver: {
				prepareSpawn(input) {
					events.push(
						`prepare:${input.mode}:${input.process_ref ?? "foreground"}`,
					);
					return {
						environment: Object.freeze({
							PATH: "/usr/bin:/bin",
							RESOURCE_001_SCOPE_ONLY: "yes",
						}),
						spawned(control) {
							observedPid = control.pid;
							events.push(`spawned:${control.pid}`);
						},
					};
				},
			},
		});

		const result = await supervisor.runForeground({
			command: nodeCommand(
				"process.stdout.write(`${process.env.RESOURCE_001_SCOPE_ONLY ?? 'missing'}:${process.env.HOME ?? 'no-home'}`);",
			),
			env: {
				HOME: "/must-not-merge",
				RESOURCE_001_INPUT_ONLY: "must-not-merge",
			},
			mode: "foreground",
			output_limit: {
				max_stdout_bytes: 1024,
				max_stderr_bytes: 1024,
			},
		});

		expect(events[0]).toBe("prepare:foreground:foreground");
		expect(events[1]).toBe(`spawned:${observedPid}`);
		expect(observedPid).toEqual(expect.any(Number));
		expect(result).toMatchObject({
			status: "exited",
			exit_code: 0,
			stdout: { text: "yes:no-home" },
		});
	});

	it("retains a live process after kill_failed and performs one real stop per later call", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
			killGraceMs: 15,
		});
		const processRef = "process_supervisor_behavior_retry_kill_failed";
		const internals = processSupervisorInternals(supervisor);
		const originalTerminate = internals.terminateChild.bind(supervisor);
		const terminationSignals: NodeJS.Signals[] = [];
		let suppressedSigkillCount = 0;
		let childPid: number | undefined;
		internals.terminateChild = (child, signal) => {
			terminationSignals.push(signal);
			if (signal === "SIGKILL" && suppressedSigkillCount === 0) {
				suppressedSigkillCount += 1;
				return;
			}
			originalTerminate(child, signal);
		};

		try {
			const started = await supervisor.startAsync(
				{
					command: nodeCommand(
						"process.on('SIGTERM', () => undefined); process.stdout.write(`ready:${process.pid}\\n`); setInterval(() => undefined, 1000);",
					),
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "ready:[0-9]+",
						timeout_ms: 1000,
					},
					output_limit: {
						max_stdout_bytes: 1024,
						max_stderr_bytes: 1024,
					},
				},
				{ processRef },
			);
			childPid = internals.processes.get(processRef)?.child.pid;
			expect(started).toMatchObject({
				mode: "background",
				process_ref: processRef,
				status: "ready",
			});
			expect(childPid).toEqual(expect.any(Number));

			const first = await supervisor.stop(processRef);
			expect(first).toMatchObject({
				process_ref: processRef,
				found: true,
				status: "kill_failed",
				stop_signal: "SIGTERM",
				escalated: true,
			});
			expect(suppressedSigkillCount).toBe(1);
			expect(terminationSignals).toEqual(["SIGTERM", "SIGKILL"]);
			expect(supervisor.snapshot(processRef)).toMatchObject({
				process_ref: processRef,
			});
			expect(isProcessTreeAlive(childPid)).toBe(true);

			const second = await supervisor.stop(processRef);
			expect(second).toMatchObject({
				process_ref: processRef,
				found: true,
				status: expect.stringMatching(/^(stopped|killed|exited)$/),
			});
			expect(terminationSignals).toEqual([
				"SIGTERM",
				"SIGKILL",
				"SIGTERM",
				"SIGKILL",
			]);
			expect(supervisor.snapshot(processRef)).toBe(undefined);
			await waitForCondition(() => !isProcessTreeAlive(childPid));
			await expect(supervisor.stop(processRef)).resolves.toMatchObject({
				process_ref: processRef,
				found: false,
				status: "not_found",
			});
		} finally {
			internals.terminateChild = originalTerminate;
			await reapManagedProcess(supervisor, processRef, childPid);
		}
	});

	it("reports genuine exit retained between kill_failed and the next stop", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
			killGraceMs: 10,
		});
		const processRef = "process_supervisor_behavior_retry_natural_exit";
		const internals = processSupervisorInternals(supervisor);
		const originalTerminate = internals.terminateChild.bind(supervisor);
		const terminationSignals: NodeJS.Signals[] = [];
		let suppressedSigkillCount = 0;
		let childPid: number | undefined;
		internals.terminateChild = (child, signal) => {
			terminationSignals.push(signal);
			if (signal === "SIGKILL" && suppressedSigkillCount === 0) {
				suppressedSigkillCount += 1;
				return;
			}
			originalTerminate(child, signal);
		};

		try {
			const started = await supervisor.startAsync(
				{
					command: `exec ${nodeCommand(
						"let stopping = false; process.on('SIGTERM', () => { if (!stopping) { stopping = true; setTimeout(() => process.exit(23), 80); } }); process.stdout.write(`ready:${process.pid}\\n`); setInterval(() => undefined, 1000);",
					)}`,
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "ready:[0-9]+",
						timeout_ms: 1000,
					},
					output_limit: {
						max_stdout_bytes: 1024,
						max_stderr_bytes: 1024,
					},
				},
				{ processRef },
			);
			childPid = internals.processes.get(processRef)?.child.pid;
			expect(started).toMatchObject({ status: "ready" });

			await expect(supervisor.stop(processRef)).resolves.toMatchObject({
				process_ref: processRef,
				found: true,
				status: "kill_failed",
				escalated: true,
			});
			expect(isProcessTreeAlive(childPid)).toBe(true);
			await waitForCondition(
				() => supervisor.snapshot(processRef)?.status === "exited",
			);

			const second = await supervisor.stop(processRef);
			expect(second).toMatchObject({
				process_ref: processRef,
				found: true,
				status: "exited",
				exit_code: 23,
				escalated: false,
			});
			expect(terminationSignals).toEqual(["SIGTERM", "SIGKILL"]);
			expect(supervisor.snapshot(processRef)).toBe(undefined);
			await expect(supervisor.stop(processRef)).resolves.toMatchObject({
				found: false,
				status: "not_found",
			});
		} finally {
			internals.terminateChild = originalTerminate;
			await reapManagedProcess(supervisor, processRef, childPid);
		}
	});

	it("reports kill_failed instead of exited when an exited root still owns a surviving process group", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
			killGraceMs: 15,
		});
		const processRef = "process_supervisor_exited_root_live_group";
		const internals = processSupervisorInternals(supervisor);
		const originalTerminate = internals.terminateChild.bind(supervisor);
		const terminationSignals: NodeJS.Signals[] = [];
		let suppressFirstSignals = true;
		let rootPid: number | undefined;
		// The group gets SIGTERM first even though its root already exited; neither first signal lands, so the stop must report kill_failed.
		internals.terminateChild = (child, signal) => {
			terminationSignals.push(signal);
			if (suppressFirstSignals) {
				if (signal === "SIGKILL") suppressFirstSignals = false;
				return;
			}
			originalTerminate(child, signal);
		};

		try {
			const childScript = "setInterval(() => undefined, 1000);";
			const started = await supervisor.startAsync(
				{
					command: nodeCommand(
						[
							"const { spawn } = require('node:child_process');",
							`const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
							"process.stdout.write(`child:${child.pid}\\n`);",
							"setTimeout(() => process.exit(0), 40);",
						].join(" "),
					),
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "child:[0-9]+",
						timeout_ms: 1000,
					},
					output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
				},
				{ processRef },
			);
			rootPid = internals.processes.get(processRef)?.child.pid;
			expect(started).toMatchObject({ status: "ready" });
			expect(rootPid).toEqual(expect.any(Number));
			await waitForCondition(
				() => supervisor.snapshot(processRef)?.status === "exited",
			);
			expect(isProcessTreeAlive(rootPid)).toBe(true);

			const first = await supervisor.stop(processRef);

			expect(first).toMatchObject({
				process_ref: processRef,
				found: true,
				status: "kill_failed",
				escalated: true,
				exit_code: 0,
			});
			expect(terminationSignals).toEqual(["SIGTERM", "SIGKILL"]);
			expect(supervisor.snapshot(processRef)).toMatchObject({
				process_ref: processRef,
				status: "exited",
			});
			expect(isProcessTreeAlive(rootPid)).toBe(true);
		} finally {
			internals.terminateChild = originalTerminate;
			await reapManagedProcess(supervisor, processRef, rootPid);
		}
	});

	it("stop waits for the process group to vanish after SIGKILL when the shell exited first and a member ignored SIGTERM", async () => {
		// Real signals, no injection: the shell exits on SIGTERM, the subshell ignores it, so only SIGKILL ends the group,
		// and the group vanishes some microseconds after the signal is sent, not at the moment it is sent.
		const supervisor = new ShellProcessSupervisor({ defaultReadinessTimeoutMs: 1000 });
		const processRef = "process_supervisor_shell_exited_member_ignores_term";
		const internals = processSupervisorInternals(supervisor);
		let shellPid: number | undefined;
		try {
			const started = await supervisor.startAsync(
				{
					// "ready" comes from the subshell after its trap is set, so SIGTERM never finds it unprotected.
					command: "(trap '' TERM; echo ready; while true; do sleep 0.02; done) & wait",
					mode: "background",
					readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 1000 },
					output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
				},
				{ processRef },
			);
			shellPid = internals.processes.get(processRef)?.child.pid;
			expect(started).toMatchObject({ status: "ready" });

			const stopped = await supervisor.stop(processRef);

			expect(stopped).toMatchObject({ process_ref: processRef, found: true, status: "killed", escalated: true, signal: "SIGKILL" });
			expect(isProcessTreeAlive(shellPid)).toBe(false);
			expect(supervisor.snapshot(processRef)).toBe(undefined);
			expect(supervisor.hasTerminalStopReceipt(processRef)).toBe(true);
		} finally {
			await reapManagedProcess(supervisor, processRef, shellPid);
		}
	});

	it("stops naturally exited managed async processes as exited evidence", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
			killGraceMs: 25,
		});
		const processRef = "process_supervisor_behavior_natural_exit_stop";

		const result = await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setTimeout(() => { process.stdout.write('done\\n'); process.exit(7); }, 25);",
				),
				mode: "background",
				readiness: {
					kind: "stdout_regex",
					pattern: "ready",
					timeout_ms: 1000,
				},
				output_limit: {
					max_stdout_bytes: 1024,
					max_stderr_bytes: 1024,
				},
			},
			{ processRef },
		);

		expect(result).toMatchObject({
			mode: "background",
			process_ref: processRef,
			status: "ready",
		});
		await waitForCondition(
			() => supervisor.snapshot(processRef)?.status === "exited",
		);

		const stop = await supervisor.stop(processRef);

		expect(stop).toMatchObject({
			process_ref: processRef,
			found: true,
			status: "exited",
			stop_signal: "SIGTERM",
			escalated: false,
			exit_code: 7,
			signal: null,
			stdout: {
				text: expect.stringContaining("done"),
				truncated: false,
			},
		});
		expect(stop).not.toHaveProperty("stdout_full_text");
		expect(supervisor.snapshot(processRef)).toBe(undefined);
		expect(supervisor.listExitedProcesses()).toEqual([]);
		await expect(supervisor.stop(processRef)).resolves.toMatchObject({
			process_ref: processRef,
			found: false,
			status: "not_found",
		});
	});
});

type ProcessSupervisorInternals = {
	processes: Map<string, { child: { pid?: number } }>;
	terminateChild(child: unknown, signal: NodeJS.Signals): void;
};

function processSupervisorInternals(
	supervisor: ShellProcessSupervisor,
): ProcessSupervisorInternals {
	return supervisor as unknown as ProcessSupervisorInternals;
}

function isProcessTreeAlive(pid: number | undefined): boolean {
	if (pid === undefined) return false;
	try {
		process.kill(process.platform === "win32" ? pid : -pid, 0);
		return true;
	} catch (error) {
		return (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			(error as { code?: string }).code !== "ESRCH"
		);
	}
}

async function reapManagedProcess(
	supervisor: ShellProcessSupervisor,
	processRef: string,
	pid: number | undefined,
): Promise<void> {
	if (supervisor.snapshot(processRef)) {
		await supervisor.stop(processRef).catch(() => undefined);
	}
	if (isProcessTreeAlive(pid)) {
		try {
			process.kill(
				process.platform === "win32" ? (pid ?? 0) : -(pid ?? 0),
				"SIGKILL",
			);
		} catch {
			// The child may have exited between the liveness probe and cleanup.
		}
	}
	await waitForCondition(() => !isProcessTreeAlive(pid));
	if (supervisor.snapshot(processRef)) {
		await supervisor.stop(processRef);
	}
	if (isProcessTreeAlive(pid)) {
		throw new Error(
			`Leaked ProcessSupervisor test process tree ${pid ?? "unknown"}.`,
		);
	}
}
