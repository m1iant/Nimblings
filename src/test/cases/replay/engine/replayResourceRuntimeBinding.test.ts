import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ShellProcessSupervisor } from "../../../../tools";
import { nodeCommand } from "../../../support/harnesses/toolsHarness";
import { ReplayResourceObservationError } from "../../../tooling/replay/engine/replayResourceContract";
import { createReplayResourceScope } from "../../../tooling/replay/engine/replayResourceScope";
import {
	attestReplayResourceRuntimeQuiescence,
	claimReplayResourceExecutionAuthority,
	claimReplayResourceRuntimeQuiescenceAttestation,
	createReplayResourceExecutionAuthority,
	createReplayResourceRuntimeBinding,
	invalidateReplayResourceExecutionAuthority,
	isReplayResourceRuntimeQuiescenceAttestationForBinding,
} from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import { testTime } from "../../../support/common/testTime";

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("SANDBOX-001 scope-backed runtime binding", () => {
	it("keeps the product listener out of the Scenario tool environment when grants are separated", async () => {
		const root = tempRoot();
		const scope = await createReplayResourceScope({
			identity: { run_id: "separated-binding", attempt_id: "attempt-separated-binding" },
			owned_paths: ownedPaths(root),
			declared_ports: [
				{ host: "127.0.0.1", port: 43_209 },
				{
					host: "127.0.0.1",
					port: 43_210,
					environment_variable: "NIMBLINGS_REPLAY_PORT",
				},
			],
			granted_ports: [
				{ host: "127.0.0.1", port: 43_209 },
				{
					host: "127.0.0.1",
					port: 43_210,
					environment_variable: "NIMBLINGS_REPLAY_PORT",
				},
			],
		});
		const binding = await createReplayResourceRuntimeBinding({
			scope,
			listener: { host: "127.0.0.1", port: 43_209 },
			observation_interval_ms: 0,
		});

		expect(binding.listener).toEqual({ host: "127.0.0.1", port: 43_209 });
		expect(binding.tool_environment.NIMBLINGS_REPLAY_PORT).toBe("43210");
		expect(Object.values(binding.tool_environment)).not.toContain("43209");
		await binding.stop_observation();
		await scope.finalize("cancelled");
	});

	it("provides the exact scope ProcessSupervisor, File boundary, listener, and scrubbed child environment", async () => {
		const root = tempRoot();
		const scope = await createReplayResourceScope({
			identity: { run_id: "runtime-binding", attempt_id: "attempt-runtime-binding" },
			owned_paths: ownedPaths(root),
			declared_ports: [
				{
					host: "127.0.0.1",
					port: 43211,
					environment_variable: "NIMBLINGS_REPLAY_PORT",
				},
			],
			granted_ports: [
				{
					host: "127.0.0.1",
					port: 43211,
					environment_variable: "NIMBLINGS_REPLAY_PORT",
				},
			],
		});
		const binding = await createReplayResourceRuntimeBinding({
			scope,
			listener: { host: "127.0.0.1", port: 43211 },
			observation_interval_ms: 0,
			host_environment: {
				PATH: "/usr/bin:/bin",
				LANG: "C",
				OPENAI_API_KEY: "synthetic-secret-canary",
				SSH_AUTH_SOCK: "/tmp/synthetic-agent",
			},
		});

		expect(binding.shell_supervisor).toBeInstanceOf(ShellProcessSupervisor);
		expect(binding.owned_paths).toEqual(scope.ownedPaths);
		expect(binding.listener).toEqual({ host: "127.0.0.1", port: 43211 });
		expect(binding.tool_environment).toEqual({
			PATH: "/usr/bin:/bin",
			LANG: "C",
			HOME: scope.ownedPaths.home,
			TMPDIR: scope.ownedPaths.tmpdir,
			PWD: scope.ownedPaths.workspace,
			NIMBLINGS_REPLAY_PORT: "43211",
		});
		expect(JSON.stringify(binding)).not.toContain("synthetic-secret-canary");
		const shellResult = await binding.shell_supervisor.runForeground({
			command: nodeCommand(
				"process.stdout.write(JSON.stringify({ HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PWD: process.env.PWD, PORT: process.env.NIMBLINGS_REPLAY_PORT, SECRET: process.env.OPENAI_API_KEY, SSH: process.env.SSH_AUTH_SOCK }))",
			),
			mode: "foreground",
			cwd: scope.ownedPaths.workspace,
			output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
		});
		expect(JSON.parse(shellResult.stdout.text)).toEqual({
			HOME: scope.ownedPaths.home,
			TMPDIR: scope.ownedPaths.tmpdir,
			PWD: scope.ownedPaths.workspace,
			PORT: "43211",
		});
		expect(
			scope.snapshot().ledger.observed.processes.find(
				(processObservation) => processObservation.role === "captain",
			)?.pid,
		).toBeGreaterThan(0);
		expect(
			await binding.file_mutation_boundary.resolveMutationPath({
				path: "nested/output.txt",
				cwd: undefined,
				default_cwd: scope.ownedPaths.workspace,
			}),
		).toBe(join(scope.ownedPaths.workspace, "nested/output.txt"));
		await expect(
			binding.file_mutation_boundary.resolveMutationPath({
				path: "../escape.txt",
				cwd: undefined,
				default_cwd: scope.ownedPaths.workspace,
			}),
		).rejects.toMatchObject({ code: "replay_file_path_not_allowed" });
		expect(
			await binding.file_mutation_boundary.resolveSearchCwd({ cwd: "." }),
		).toBe(scope.ownedPaths.workspace);
		expect(
			await binding.file_mutation_boundary.resolveSearchCwd({
				cwd: "nested",
			}),
		).toBe(join(scope.ownedPaths.workspace, "nested"));
		await expect(
			binding.file_mutation_boundary.resolveSearchCwd({
				cwd: scope.ownedPaths.session,
			}),
		).rejects.toMatchObject({ code: "replay_file_path_not_allowed" });
		await binding.stop_observation();
		await scope.finalize("succeeded");
	});

	it("binds one-use authority to exact run, mode, scenario, and runtime binding", async () => {
		const root = tempRoot();
		const scope = await createReplayResourceScope({
			identity: { run_id: "authority-run", attempt_id: "authority-attempt" },
			owned_paths: ownedPaths(root),
			declared_ports: [{ host: "127.0.0.1", port: 43212 }],
			granted_ports: [{ host: "127.0.0.1", port: 43212 }],
		});
		const binding = await createReplayResourceRuntimeBinding({
			scope,
			listener: { host: "127.0.0.1", port: 43212 },
			observation_interval_ms: 0,
		});
		const authority = createReplayResourceExecutionAuthority({
			binding,
			mode: "replay",
			scenario_id: "synthetic-scenario",
		});
		const claim = claimReplayResourceExecutionAuthority(authority, "replay");
		expect(claim).toMatchObject({
			run_id: "authority-run",
			attempt_id: "authority-attempt",
			mode: "replay",
			scenario_id: "synthetic-scenario",
		});
		expect(claim.binding).toBe(binding);
		expect(() =>
			claimReplayResourceExecutionAuthority(authority, "replay"),
		).toThrow(/resource execution capability is invalid/i);
		invalidateReplayResourceExecutionAuthority(authority);
		await binding.stop_observation();
		await scope.finalize("cancelled");
	});

	it("binds the opaque quiescence attestation to one exact issued runtime binding", async () => {
		const first = await runtimeBindingFixture("quiescence-first");
		const second = await runtimeBindingFixture("quiescence-second");
		try {
			expect(
				claimReplayResourceRuntimeQuiescenceAttestation(first.binding),
			).toBeUndefined();
			expect(
				isReplayResourceRuntimeQuiescenceAttestationForBinding(
					{} as never,
					first.binding,
				),
			).toBe(false);

			attestReplayResourceRuntimeQuiescence(first.binding);
			const attestation =
				claimReplayResourceRuntimeQuiescenceAttestation(first.binding);
			expect(attestation).toBeDefined();
			expect(
				isReplayResourceRuntimeQuiescenceAttestationForBinding(
					attestation,
					first.binding,
				),
			).toBe(true);
			expect(
				isReplayResourceRuntimeQuiescenceAttestationForBinding(
					attestation,
					second.binding,
				),
			).toBe(false);
			expect(
				isReplayResourceRuntimeQuiescenceAttestationForBinding(
					undefined,
					first.binding,
				),
			).toBe(false);
		} finally {
			await first.binding.stop_observation();
			await second.binding.stop_observation();
			await first.scope.finalize("cancelled");
			await second.scope.finalize("cancelled");
		}
	});

	it("keeps Session process ownership separate while registering both in the same resource scope", async () => {
		const fixture = await runtimeBindingFixture("session-ownership");
		const first = fixture.binding.create_session_shell_supervisor();
		const second = fixture.binding.create_session_shell_supervisor();
		const input = { command: "sleep 15", mode: "background" as const, output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 } };
		try {
			await first.startAsync(input, { processRef: "process_session_first" });
			await second.startAsync(input, { processRef: "process_session_second" });
			expect(first.listHeldProcessRefs()).toEqual(["process_session_first"]);
			expect(second.listHeldProcessRefs()).toEqual(["process_session_second"]);
			expect(first.snapshot("process_session_second")).toBeUndefined();
			expect(fixture.scope.snapshot().ledger.observed.processes.filter(process => process.role === "captain")).toHaveLength(2);
			await first.stop("process_session_first");
			expect(first.listHeldProcessRefs()).toEqual([]);
			expect(second.snapshot("process_session_second")?.status).toBe("ready");
		} finally {
			for (const supervisor of [first, second]) for (const ref of supervisor.listHeldProcessRefs()) await supervisor.stop(ref, "SIGKILL");
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("cancelled");
		}
	});

	it("remediation 257 resolves a relative shell cwd against the owned workspace", async () => {
		const fixture = await runtimeBindingFixture("relative-cwd");
		const nested = join(fixture.owned.workspace, "nested");
		mkdirSync(nested);
		try {
			const result = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write(process.cwd())"),
				mode: "foreground",
				cwd: "nested",
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(result.error).toBeUndefined();
			expect(result.status).toBe("exited");
			expect(result.stdout.text).toBe(realpathSync(nested));
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("cancelled");
		}
	});

	it("remediation 257 rejects an arbitrary workspace symlink before a child starts", async () => {
		const fixture = await runtimeBindingFixture("symlink-escape");
		const external = join(fixture.root, "external");
		const sentinel = join(external, "must-not-exist.txt");
		mkdirSync(external);
		symlinkSync(external, join(fixture.owned.workspace, "escape"));
		try {
			const result = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand(
					`require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "started")`,
				),
				mode: "foreground",
				cwd: join(fixture.owned.workspace, "escape"),
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(result).toMatchObject({
				status: "failed",
				error: { code: "replay_resource_shell_cwd_not_allowed" },
			});
			expect(existsSync(sentinel)).toBe(false);
		} finally {
			rmSync(sentinel, { force: true });
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("cancelled");
		}
	});

	it("remediation 257 rejects a missing tail whose nearest existing ancestor is an escaping symlink", async () => {
		const fixture = await runtimeBindingFixture("missing-tail-symlink");
		const external = join(fixture.root, "external");
		mkdirSync(external);
		symlinkSync(external, join(fixture.owned.workspace, "escape"));
		try {
			const result = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write('must-not-start')"),
				mode: "foreground",
				cwd: join(fixture.owned.workspace, "escape", "missing", "tail"),
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(result).toMatchObject({
				status: "failed",
				error: { code: "replay_resource_shell_cwd_not_allowed" },
			});
			expect(result.stdout.text).toBe("");
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("cancelled");
		}
	});

	it("remediation 257 grants the production .nimblings session symlink only as an explicit normalized shell root", async () => {
		const fixture = await runtimeBindingFixture("session-root", [
			"workspace",
			"session",
		]);
		symlinkSync(fixture.owned.session, join(fixture.owned.workspace, ".nimblings"));
		try {
			expect(fixture.binding.shell_cwd_root_ids).toEqual([
				"workspace",
				"session",
			]);
			const result = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write(process.cwd())"),
				mode: "foreground",
				cwd: join(fixture.owned.workspace, ".nimblings"),
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(result.error).toBeUndefined();
			expect(result.status).toBe("exited");
			expect(result.stdout.text).toBe(realpathSync(fixture.owned.session));
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("cancelled");
		}
	});

	it("remediation 261 joins an in-flight periodic observation before stop returns", async () => {
		const root = tempRoot();
		const owned = ownedPaths(root);
		let resolveObservation!: () => void;
		const observationGate = new Promise<void>((resolve) => {
			resolveObservation = resolve;
		});
		let observationStarted = false;
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "runtime-observer-join",
				attempt_id: "attempt-runtime-observer-join",
			},
			owned_paths: owned,
			declared_ports: [{ host: "127.0.0.1", port: 43_215 }],
			granted_ports: [{ host: "127.0.0.1", port: 43_215 }],
			observer: {
				capabilityReport: () => ({
					schema_version: 1,
					adapter: "darwin_lsof_snapshot",
					capabilities: {
						structured_file_mutation_boundary: "enforce",
						process_spawn_registration: "continuous",
						process_descendants: "snapshot",
						open_files: "snapshot",
						sockets: "snapshot",
						port_release_verification: "snapshot",
						workspace_manifest: "snapshot",
						protected_root_manifest: "snapshot",
						syscall_history: "unsupported",
						network_pre_packet_denial: "unsupported",
						hostile_code_confinement: "unsupported",
					},
				}),
				async snapshot() {
					observationStarted = true;
					await observationGate;
					return { processes: [], files: [], sockets: [] };
				},
				async isPortReleased() {
					return true;
				},
			},
		});
		const prepared = scope.createProcessSpawnObserver().prepareSpawn({
			mode: "background",
			process_ref: "observer-join-fixture",
			command: "offline-fixture",
			cwd: owned.workspace,
		});
		prepared.spawned({
			pid: 999_261,
			process_group_id: 999_261,
			process_ref: "observer-join-fixture",
			async stop() {},
			isTreeAlive: () => false,
		});
		const binding = await createReplayResourceRuntimeBinding({
			scope,
			listener: { host: "127.0.0.1", port: 43_215 },
			observation_interval_ms: 1,
		});
		while (!observationStarted) {
			await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1));
		}
		let stopped = false;
		const stopping = binding.stop_observation().finally(() => {
			stopped = true;
		});
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 2_050));
		const stoppedBeforeObservationJoined = stopped;
		resolveObservation();
		await stopping.catch(() => undefined);
		expect(stoppedBeforeObservationJoined).toBe(false);
		expect(stopped).toBe(true);
		await scope.finalize("cancelled");
	}, testTime(10_000));

	it("uses lifecycle-boundary snapshots by default and keeps finalization fail-closed", async () => {
		const root = tempRoot();
		const owned = ownedPaths(root);
		let snapshotCalls = 0;
		let failSnapshot = false;
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "runtime-observer-boundaries",
				attempt_id: "attempt-runtime-observer-boundaries",
			},
			owned_paths: owned,
			declared_ports: [{ host: "127.0.0.1", port: 43_216 }],
			granted_ports: [{ host: "127.0.0.1", port: 43_216 }],
			observer: {
				capabilityReport: () => ({
					schema_version: 1,
					adapter: "darwin_lsof_snapshot",
					capabilities: {
						structured_file_mutation_boundary: "enforce",
						process_spawn_registration: "continuous",
						process_descendants: "snapshot",
						open_files: "snapshot",
						sockets: "snapshot",
						port_release_verification: "snapshot",
						workspace_manifest: "snapshot",
						protected_root_manifest: "snapshot",
						syscall_history: "unsupported",
						network_pre_packet_denial: "unsupported",
						hostile_code_confinement: "unsupported",
					},
				}),
				async snapshot() {
					snapshotCalls += 1;
					if (failSnapshot) {
						throw new ReplayResourceObservationError(
							"snapshot_budget_exceeded",
						);
					}
					return { processes: [], files: [], sockets: [] };
				},
				async isPortReleased() {
					return true;
				},
			},
		});
		const prepared = scope.createProcessSpawnObserver().prepareSpawn({
			mode: "background",
			process_ref: "observer-boundary-fixture",
			command: "offline-fixture",
			cwd: owned.workspace,
		});
		prepared.spawned({
			pid: 999_262,
			process_group_id: 999_262,
			process_ref: "observer-boundary-fixture",
			async stop() {},
			isTreeAlive: () => false,
		});
		const binding = await createReplayResourceRuntimeBinding({
			scope,
			listener: { host: "127.0.0.1", port: 43_216 },
		});

		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
		expect(snapshotCalls).toBe(0);
		await Promise.all([
			binding.stop_observation(),
			binding.stop_observation(),
		]);
		expect(snapshotCalls).toBe(1);

		failSnapshot = true;
		attestReplayResourceRuntimeQuiescence(binding);
		const report = await scope.finalize(
			"succeeded",
			claimReplayResourceRuntimeQuiescenceAttestation(binding),
		);
		expect(snapshotCalls).toBe(2);
		expect(report.status).toBe("failed");
		expect(report.violations).toEqual([
			expect.objectContaining({
				code: "resource_observation_failed",
				action: "attempt_failed",
				observed: {
					adapter: "darwin_lsof_snapshot",
					reason: "snapshot_budget_exceeded",
				},
			}),
		]);
		expect(report.cleanup.status).toBe("completed");
	});

	it("propagates managed NIMBLINGS_SCRATCH_DIR and NIMBLINGS_RUN_DIR inside owned tmpdir and rejects escapes", async () => {
		const fixture = await runtimeBindingFixture("managed-scratch-run-env");
		const scratchDir = join(fixture.owned.tmpdir, "nimblings-scratch", "turn-1");
		const runDir = join(fixture.owned.tmpdir, "nimblings-scratch", "run-1");
		mkdirSync(scratchDir, { recursive: true });
		mkdirSync(runDir, { recursive: true });
		const escapeTarget = join(fixture.root, "outside-tmpdir");
		mkdirSync(escapeTarget, { recursive: true });
		const escapeLink = join(fixture.owned.tmpdir, "escape-link");
		symlinkSync(escapeTarget, escapeLink);
		try {
			const okResult = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand(
					"process.stdout.write(JSON.stringify({scratch: process.env.NIMBLINGS_SCRATCH_DIR, run: process.env.NIMBLINGS_RUN_DIR, home: process.env.HOME, evil: process.env.EVIL_VAR ?? null}))",
				),
				mode: "foreground",
				env: {
					NIMBLINGS_SCRATCH_DIR: scratchDir,
					NIMBLINGS_RUN_DIR: runDir,
					HOME: escapeTarget,
					EVIL_VAR: "nope",
				},
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(okResult.error).toBeUndefined();
			expect(okResult.status).toBe("exited");
			expect(JSON.parse(okResult.stdout.text)).toEqual({
				scratch: realpathSync(scratchDir),
				run: realpathSync(runDir),
				home: fixture.owned.home,
				evil: null,
			});

			const escapedDirect = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write('must-not-run')"),
				mode: "foreground",
				env: { NIMBLINGS_SCRATCH_DIR: escapeTarget },
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(escapedDirect).toMatchObject({
				status: "failed",
				error: { code: "shell_observer_prepare_failed" },
			});

			const escapedSymlink = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write('must-not-run')"),
				mode: "foreground",
				env: { NIMBLINGS_RUN_DIR: join(escapeLink, "sub") },
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(escapedSymlink).toMatchObject({
				status: "failed",
				error: { code: "shell_observer_prepare_failed" },
			});

			// Reject ".." traversal (even when lexical normalization lands inside tmpdir or mixes with symlinks).
			const dotDotTraversal = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write('must-not-run')"),
				mode: "foreground",
				env: { NIMBLINGS_SCRATCH_DIR: `${escapeLink}/../nimblings-scratch/turn-1` },
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(dotDotTraversal).toMatchObject({
				status: "failed",
				error: { code: "shell_observer_prepare_failed" },
			});

			// Reject dangling symlinks inside tmpdir.
			const danglingLink = join(fixture.owned.tmpdir, "dangling-scratch-link");
			symlinkSync(join(escapeTarget, "does-not-exist"), danglingLink);
			const danglingResult = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write('must-not-run')"),
				mode: "foreground",
				env: { NIMBLINGS_SCRATCH_DIR: danglingLink },
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(danglingResult).toMatchObject({
				status: "failed",
				error: { code: "shell_observer_prepare_failed" },
			});

			// Reject tmpdir itself (must be a strict subdirectory) and missing subdirectories.
			const tmpdirRootResult = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write('must-not-run')"),
				mode: "foreground",
				env: { NIMBLINGS_SCRATCH_DIR: fixture.owned.tmpdir },
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(tmpdirRootResult).toMatchObject({
				status: "failed",
				error: { code: "shell_observer_prepare_failed" },
			});

			const missingDirResult = await fixture.binding.shell_supervisor.runForeground({
				command: nodeCommand("process.stdout.write('must-not-run')"),
				mode: "foreground",
				env: { NIMBLINGS_RUN_DIR: join(fixture.owned.tmpdir, "never-created") },
				output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
			});
			expect(missingDirResult).toMatchObject({
				status: "failed",
				error: { code: "shell_observer_prepare_failed" },
			});
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("cancelled");
		}
	});
});

async function runtimeBindingFixture(
	suffix: string,
	shellCwdRootIds: readonly ("workspace" | "session")[] = ["workspace"],
) {
	const root = tempRoot();
	const owned = ownedPaths(root);
	const scope = await createReplayResourceScope({
		identity: {
			run_id: `runtime-${suffix}`,
			attempt_id: `attempt-${suffix}`,
		},
		owned_paths: owned,
		declared_ports: [{ host: "127.0.0.1", port: 43_214 }],
		granted_ports: [{ host: "127.0.0.1", port: 43_214 }],
	});
	const binding = await createReplayResourceRuntimeBinding({
		scope,
		listener: { host: "127.0.0.1", port: 43_214 },
		observation_interval_ms: 0,
		shell_cwd_root_ids: shellCwdRootIds,
	} as any);
	return { root, owned, scope, binding };
}

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "nimblings-runtime-binding-test-"));
	tempRoots.push(root);
	return root;
}

function ownedPaths(root: string) {
	return {
		workspace: join(root, "workspace"),
		session: join(root, "session"),
		home: join(root, "home"),
		tmpdir: join(root, "tmpdir"),
	};
}
