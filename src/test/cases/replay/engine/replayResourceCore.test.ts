import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ShellProcessSupervisor } from "../../../../tools/shell/processSupervisor";
import { freeTcpPort, nodeCommand, waitForCondition } from "../../../support/harnesses/toolsHarness";
import {
	REPLAY_RESOURCE_CONTRACT_VERSION,
	ReplayResourceObservationError,
	unsupportedCapabilityStatuses,
	type ReplayResourceObserver,
	type ReplayResourceOwnedPaths,
} from "../../../tooling/replay/engine/replayResourceContract";
import {
	DarwinReplayResourceObserver,
	darwinReplayResourceCapabilityReport,
} from "../../../tooling/replay/engine/replayResourceDarwin";
import { parseReplayResourceFinalReport } from "../../../tooling/replay/engine/replayResourceReport";
import {
	createReplayResourceScope as createReplayResourceScopeUntracked,
	type CreateReplayResourceScopeInput,
	type ReplayResourceScope,
} from "../../../tooling/replay/engine/replayResourceScope";
import { testTime } from "../../../support/common/testTime";
import { ReplayManifestCaptureDiagnostics, captureReplayResourceManifest } from "../../../tooling/replay/engine/replayResourceManifest";

const temporaryRoots: string[] = [];
const activeScopes: ReplayResourceScope[] = [];

afterEach(async () => {
	for (const scope of activeScopes.splice(0)) {
		await scope.finalize("cancelled");
	}
	for (const root of temporaryRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("RESOURCE-001 replay resource scope", () => {
	it("keeps the legacy v1 coordinator contract strict while separating declared, granted, observed, and verified resource state", async () => {
		const fixture = resourceFixture("state-separation");
		const scope = await createReplayResourceScope({
			identity: { run_id: "resource-run", attempt_id: "attempt-01" },
			owned_paths: fixture.owned,
			declared_ports: [{ host: "127.0.0.1", port: 41001 }],
			granted_ports: [{ host: "127.0.0.1", port: 41002 }],
			protected_roots: [{ root_id: "protected", path: fixture.protected }],
		});

		const snapshot = scope.snapshot();

		expect(REPLAY_RESOURCE_CONTRACT_VERSION).toBe(1);
		expect(unsupportedCapabilityStatuses()).toEqual({
			mount_boundary: "unsupported",
			pid_namespace: "unsupported",
			user_namespace: "unsupported",
			network_namespace: "unsupported",
			cgroup_resource_controls: "unsupported",
			provider_isolation: "unsupported",
			race_safe_file_operations: "unsupported",
			cleanup_verification: "unsupported",
		});
		expect(snapshot).toMatchObject({
			schema_version: 1,
			identity: { run_id: "resource-run", attempt_id: "attempt-01" },
			ledger: {
				declared: { ports: [{ host: "127.0.0.1", port: 41001 }] },
				granted: { ports: [{ host: "127.0.0.1", port: 41002 }] },
				observed: { processes: [], files: [], sockets: [] },
				verified: {
					process_scope_empty: false,
					owned_paths_removed: false,
				},
			},
		});
		expect(snapshot.ledger.declared).not.toBe(snapshot.ledger.granted);
		expect(snapshot.ledger.granted).not.toBe(snapshot.ledger.observed);
		expect(snapshot.ledger.observed).not.toBe(snapshot.ledger.verified);

		await scope.finalize("cancelled");
	});

	it("fails closed when a granted port has no observer capable of verifying release", async () => {
		const fixture = resourceFixture("unavailable-port-proof");
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-unavailable-port",
				attempt_id: "attempt-unavailable-port",
			},
			owned_paths: fixture.owned,
			declared_ports: [{ host: "127.0.0.1", port: 41_003 }],
			granted_ports: [{ host: "127.0.0.1", port: 41_003 }],
		});

		const report = await scope.finalize("succeeded");

		expect(report.capability_report).toMatchObject({
			adapter: "unavailable",
			capabilities: { port_release_verification: "unsupported" },
		});
		expect(report.status).toBe("failed");
		expect(report.ledger.verified.ports).toEqual([
			{ host: "127.0.0.1", port: 41_003, released: false },
		]);
		expect(report.cleanup).toEqual({
			status: "completed_with_failures",
			errors: [
				{
					component: "port_verification",
					path_kind: null,
					code: "port_release_verification_failed",
				},
			],
		});
	});

	it("retries one batch snapshot for a mixed 65-port result and completes after every port is released", async () => {
		const fixture = resourceFixture("batch-port-release");
		const ports = Array.from({ length: 65 }, (_, index) => ({
			host: "127.0.0.1",
			port: 41_100 + index,
		}));
		let batchCalls = 0;
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot() {
				return { processes: [], files: [], sockets: [] };
			},
			async isPortReleased() {
				throw new Error("singular port check must not run");
			},
			async arePortsReleased(received) {
				batchCalls += 1;
				expect(received).toEqual(ports);
				return received.map((_, index) => batchCalls > 1 || index !== 64);
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-batch-port-release",
				attempt_id: "attempt-batch-port-release",
			},
			owned_paths: fixture.owned,
			declared_ports: ports,
			granted_ports: ports,
			observer,
		});

		const report = await scope.finalize("succeeded");

		expect(batchCalls).toBe(2);
		expect(report.status).toBe("completed");
		expect(report.cleanup).toEqual({ status: "completed", errors: [] });
		expect(report.ledger.verified.ports).toHaveLength(65);
		expect(report.ledger.verified.ports.every((port) => port.released)).toBe(true);
	});

	it("fails closed when batch port results have the wrong length or a non-boolean entry", async () => {
		const fixture = resourceFixture("malformed-batch-port-release");
		const ports = [
			{ host: "127.0.0.1", port: 41_200 },
			{ host: "127.0.0.1", port: 41_201 },
		];
		let batchCalls = 0;
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot() {
				return { processes: [], files: [], sockets: [] };
			},
			async isPortReleased() {
				return true;
			},
			async arePortsReleased() {
				batchCalls += 1;
				return batchCalls % 2 === 1
					? [true]
					: ([true, "true"] as unknown as readonly boolean[]);
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-malformed-batch",
				attempt_id: "attempt-malformed-batch",
			},
			owned_paths: fixture.owned,
			declared_ports: ports,
			granted_ports: ports,
			observer,
		});

		const report = await scope.finalize("succeeded");

		expect(batchCalls).toBe(40);
		expect(report.status).toBe("failed");
		expect(report.ledger.verified.ports).toEqual([
			{ ...ports[0], released: false },
			{ ...ports[1], released: false },
		]);
		expect(report.cleanup.errors).toHaveLength(2);
		expect(report.cleanup.errors.every((error) =>
			error.code === "port_release_verification_failed"
		)).toBe(true);
	}, testTime(5_000));

	it("does not combine alternating partial releases from different batch snapshots", async () => {
		const fixture = resourceFixture("alternating-batch-port-release");
		const ports = [
			{ host: "127.0.0.1", port: 41_210 },
			{ host: "127.0.0.1", port: 41_211 },
		];
		let batchCalls = 0;
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot() {
				return { processes: [], files: [], sockets: [] };
			},
			async isPortReleased() {
				throw new Error("singular port check must not run");
			},
			async arePortsReleased() {
				batchCalls += 1;
				return batchCalls % 2 === 1 ? [true, false] : [false, true];
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-alternating-batch",
				attempt_id: "attempt-alternating-batch",
			},
			owned_paths: fixture.owned,
			declared_ports: ports,
			granted_ports: ports,
			observer,
		});

		const report = await scope.finalize("succeeded");

		expect(batchCalls).toBe(40);
		expect(report.status).toBe("failed");
		expect(report.ledger.verified.ports).toEqual([
			{ ...ports[0], released: false },
			{ ...ports[1], released: true },
		]);
		expect(report.cleanup.errors).toEqual([
			{
				component: "port_verification",
				path_kind: null,
				code: "port_release_verification_failed",
			},
		]);
	}, testTime(5_000));

	it("falls back to singular checks for a legacy observer and retries each busy port", async () => {
		const fixture = resourceFixture("singular-port-release-fallback");
		const ports = [
			{ host: "127.0.0.1", port: 41_300 },
			{ host: "127.0.0.1", port: 41_301 },
		];
		const calls = new Map<number, number>();
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot() {
				return { processes: [], files: [], sockets: [] };
			},
			async isPortReleased(ignoredHost, port) {
				const next = (calls.get(port) ?? 0) + 1;
				calls.set(port, next);
				return next > 1;
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-singular-fallback",
				attempt_id: "attempt-singular-fallback",
			},
			owned_paths: fixture.owned,
			declared_ports: ports,
			granted_ports: ports,
			observer,
		});

		const report = await scope.finalize("succeeded");

		expect(report.status).toBe("completed");
		expect(report.cleanup).toEqual({ status: "completed", errors: [] });
		expect(calls).toEqual(new Map([[41_300, 2], [41_301, 2]]));
	});

	it.each(["timed_out", "cancelled"] as const)(
		"batch-verifies a released port while preserving the %s attempt outcome",
		async (outcome) => {
			const fixture = resourceFixture(`batch-${outcome}`);
			const observer: ReplayResourceObserver = {
				capabilityReport: darwinReplayResourceCapabilityReport,
				async snapshot() {
					return { processes: [], files: [], sockets: [] };
				},
				async isPortReleased() {
					throw new Error("singular port check must not run");
				},
				async arePortsReleased() {
					return [true];
				},
			};
			const scope = await createReplayResourceScope({
				identity: {
					run_id: `resource-batch-${outcome}`,
					attempt_id: `attempt-batch-${outcome}`,
				},
				owned_paths: fixture.owned,
				declared_ports: [{ host: "127.0.0.1", port: 41_400 }],
				granted_ports: [{ host: "127.0.0.1", port: 41_400 }],
				observer,
			});

			const report = await scope.finalize(outcome);

			expect(report.outcome).toBe(outcome);
			expect(report.status).toBe("failed");
			expect(report.cleanup).toEqual({ status: "completed", errors: [] });
			expect(report.ledger.verified.ports).toEqual([
				{ host: "127.0.0.1", port: 41_400, released: true },
			]);
		},
	);

	it("rejects nested owned paths before creating any owned directory", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "nimblings-resource-001-owned-overlap-"),
		);
		temporaryRoots.push(root);
		const owned: ReplayResourceOwnedPaths = {
			workspace: join(root, "owned"),
			session: join(root, "owned", "session"),
			home: join(root, "home"),
			tmpdir: join(root, "tmp"),
		};
		let rejection: unknown;
		let unexpectedScope: ReplayResourceScope | undefined;

		try {
			unexpectedScope = await createReplayResourceScopeUntracked({
				identity: {
					run_id: "resource-owned-overlap",
					attempt_id: "attempt-owned-overlap",
				},
				owned_paths: owned,
			});
		} catch (error) {
			rejection = error;
		}
		const pathsCreatedBeforeCleanup = Object.values(owned).filter((path) =>
			existsSync(path),
		);
		if (unexpectedScope) await unexpectedScope.finalize("cancelled");

		expect(rejection).toEqual(
			expect.objectContaining({
				message: "Replay resource owned paths must not overlap.",
			}),
		);
		expect(pathsCreatedBeforeCleanup).toEqual([]);
	});

	it("rejects owned-path overlap through an existing symlink ancestor before directory creation", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "nimblings-resource-001-owned-symlink-overlap-"),
		);
		temporaryRoots.push(root);
		const realParent = join(root, "real-parent");
		const aliasParent = join(root, "alias-parent");
		mkdirSync(realParent, { recursive: true });
		symlinkSync(realParent, aliasParent);
		const owned: ReplayResourceOwnedPaths = {
			workspace: join(aliasParent, "workspace"),
			session: join(realParent, "workspace", "session"),
			home: join(root, "home"),
			tmpdir: join(root, "tmp"),
		};
		let rejection: unknown;
		let unexpectedScope: ReplayResourceScope | undefined;

		try {
			unexpectedScope = await createReplayResourceScopeUntracked({
				identity: {
					run_id: "resource-owned-symlink-overlap",
					attempt_id: "attempt-owned-symlink-overlap",
				},
				owned_paths: owned,
			});
		} catch (error) {
			rejection = error;
		}
		const pathsCreatedBeforeCleanup = Object.values(owned).filter((path) =>
			existsSync(path),
		);
		if (unexpectedScope) await unexpectedScope.finalize("cancelled");

		expect(rejection).toEqual(
			expect.objectContaining({
				message: "Replay resource owned paths must not overlap.",
			}),
		);
		expect(pathsCreatedBeforeCleanup).toEqual([]);
	});

	it("admits 65 aggregate ports and rejects 66 before creating owned directories", async () => {
		const admittedFixture = resourceFixture("port-capacity");
		const admitted = await createReplayResourceScopeUntracked({
			identity: {
				run_id: "resource-port-capacity",
				attempt_id: "attempt-port-capacity",
			},
			owned_paths: admittedFixture.owned,
			granted_ports: Array.from({ length: 65 }, (_, index) => ({
				host: "127.0.0.1",
				port: 42_000 + index,
			})),
		});
		expect(admitted.snapshot().ledger.granted.ports).toHaveLength(65);
		await admitted.finalize("cancelled");

		const rejectedFixture = resourceFixture("port-limit");

		await expect(
			createReplayResourceScopeUntracked({
				identity: {
					run_id: "resource-port-limit",
					attempt_id: "attempt-port-limit",
				},
				owned_paths: rejectedFixture.owned,
				granted_ports: Array.from({ length: 66 }, (_, index) => ({
					host: "127.0.0.1",
					port: 42_000 + index,
				})),
			}),
		).rejects.toThrow("Replay resource port limit exceeded.");
		expect(
			Object.values(rejectedFixture.owned).filter((path) => existsSync(path)),
		).toEqual([]);
	});

	it("rejects a pre-existing owned path without deleting or creating sibling paths", async () => {
		const fixture = resourceFixture("pre-existing-owned-path");
		mkdirSync(fixture.owned.workspace);
		const marker = join(fixture.owned.workspace, "user-marker.txt");
		writeFileSync(marker, "preserve existing content\n", "utf8");

		await expect(
			createReplayResourceScopeUntracked({
				identity: {
					run_id: "resource-pre-existing",
					attempt_id: "attempt-pre-existing",
				},
				owned_paths: fixture.owned,
			}),
		).rejects.toThrow("Replay resource owned path already exists.");
		expect(readFileSync(marker, "utf8")).toBe("preserve existing content\n");
		expect(existsSync(fixture.owned.session)).toBe(false);
		expect(existsSync(fixture.owned.home)).toBe(false);
		expect(existsSync(fixture.owned.tmpdir)).toBe(false);
	});

	it("builds an explicit tool-child environment with owned directories and excludes host credentials", async () => {
		const fixture = resourceFixture("environment");
		const scope = await createReplayResourceScope({
			identity: { run_id: "resource-env", attempt_id: "attempt-env" },
			owned_paths: fixture.owned,
		});

		const environment = scope.buildToolEnvironment({
			PATH: "/test/bin:/usr/bin:/bin",
			LANG: "en_US.UTF-8",
			LC_ALL: "C",
			TZ: "UTC",
			TERM: "xterm-256color",
			OPENAI_API_KEY: "must-not-leak",
			ANTHROPIC_API_KEY: "must-not-leak",
			AWS_SECRET_ACCESS_KEY: "must-not-leak",
			GOOGLE_APPLICATION_CREDENTIALS: "/must/not/leak.json",
			SSH_AUTH_SOCK: "/must/not/leak.sock",
			HOME: "/real/user/home",
			UNRELATED_HOST_SECRET: "must-not-leak",
		});

		expect(Object.getPrototypeOf(environment)).toBeNull();
		expect(Object.isFrozen(environment)).toBe(true);
		expect(environment).toEqual({
			PATH: "/test/bin:/usr/bin:/bin",
			LANG: "en_US.UTF-8",
			LC_ALL: "C",
			TZ: "UTC",
			TERM: "xterm-256color",
			HOME: fixture.owned.home,
			TMPDIR: fixture.owned.tmpdir,
			PWD: fixture.owned.workspace,
		});
		for (const excluded of [
			"OPENAI_API_KEY",
			"ANTHROPIC_API_KEY",
			"AWS_SECRET_ACCESS_KEY",
			"GOOGLE_APPLICATION_CREDENTIALS",
			"SSH_AUTH_SOCK",
			"UNRELATED_HOST_SECRET",
		]) {
			expect(environment).not.toHaveProperty(excluded);
		}

		await scope.finalize("succeeded");
	});

	it("inventories workspace and protected-root changes, fails closed, and retains an unknown external file", async () => {
		const fixture = resourceFixture("manifest");
		writeFileSync(join(fixture.protected, "baseline.txt"), "stable\n", "utf8");
		const scope = await createReplayResourceScope({
			identity: { run_id: "resource-manifest", attempt_id: "attempt-manifest" },
			owned_paths: fixture.owned,
			protected_roots: [{ root_id: "repo", path: fixture.protected }],
		});
		writeFileSync(join(fixture.owned.workspace, "generated.txt"), "owned\n", "utf8");
		const unknownExternal = join(fixture.protected, "unknown-external.txt");
		writeFileSync(unknownExternal, "retain me\n", "utf8");

		const report = await scope.finalize("succeeded");

		expect(report.status).toBe("failed");
		expect(report.automatic_llm_retry).toBe(false);
		expect(report.violations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: "protected_root_changed" }),
			]),
		);
		expect(report.ledger.observed.workspace_changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: "generated.txt", change: "created" }),
			]),
		);
		expect(report.ledger.observed.protected_root_changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					root_id: "repo",
					path: "unknown-external.txt",
					change: "created",
				}),
			]),
		);
		expect(existsSync(unknownExternal)).toBe(true);
		expect(readFileSync(unknownExternal, "utf8")).toBe("retain me\n");
		for (const ownedPath of Object.values(fixture.owned)) {
			expect(existsSync(ownedPath)).toBe(false);
		}
	});

	it("reports partial cleanup failure and returns the exact same finalized report on repeated calls", async () => {
		const fixture = resourceFixture("partial-cleanup");
		let removeCalls = 0;
		const scope = await createReplayResourceScope({
			identity: { run_id: "resource-partial", attempt_id: "attempt-partial" },
			owned_paths: fixture.owned,
			cleanup: {
				async remove_owned_path(path) {
					removeCalls += 1;
					if (path === fixture.owned.tmpdir) {
						throw new Error("private cleanup sentinel");
					}
					rmSync(path, { recursive: true, force: true });
				},
			},
		});

		const first = scope.finalize("failed");
		const second = scope.finalize("succeeded");
		expect(second).toBe(first);
		const report = await first;
		const repeated = await scope.finalize("cancelled");

		expect(repeated).toBe(report);
		expect(removeCalls).toBe(4);
		expect(report).toMatchObject({
			status: "failed",
			outcome: "failed",
			automatic_llm_retry: false,
			cleanup: {
				status: "completed_with_failures",
				errors: [
					{
						component: "owned_path",
						path_kind: "tmpdir",
						code: "owned_path_remove_failed",
					},
				],
			},
		});
		expect(JSON.stringify(report)).not.toContain("private cleanup sentinel");
	});

	it("remediation 259 reports every no-op owned-path removal as a structured cleanup failure", async () => {
		const fixture = resourceFixture("noop-remover");
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-noop-remover",
				attempt_id: "attempt-noop-remover",
			},
			owned_paths: fixture.owned,
			cleanup: {
				async remove_owned_path() {
					// Intentionally claim completion without removing the owned path.
				},
			},
		});

		const report = await scope.finalize("succeeded");

		expect(report).toMatchObject({
			status: "failed",
			cleanup: {
				status: "completed_with_failures",
				errors: [
					{
						component: "owned_path",
						path_kind: "workspace",
						code: "owned_path_remove_failed",
					},
					{
						component: "owned_path",
						path_kind: "session",
						code: "owned_path_remove_failed",
					},
					{
						component: "owned_path",
						path_kind: "home",
						code: "owned_path_remove_failed",
					},
					{
						component: "owned_path",
						path_kind: "tmpdir",
						code: "owned_path_remove_failed",
					},
				],
			},
			ledger: { verified: { owned_paths_removed: false } },
		});
	});

	it("remediation 261 does not publish finalization before a started owned-path removal has joined", async () => {
		const fixture = resourceFixture("joined-remover");
		let lateMutation = false;
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-joined-remover",
				attempt_id: "attempt-joined-remover",
			},
			owned_paths: fixture.owned,
			cleanup: {
				async remove_owned_path(path) {
					if (path === fixture.owned.tmpdir) {
						await new Promise<void>((resolveDelay) =>
							setTimeout(resolveDelay, 2_100),
						);
						lateMutation = true;
					}
					rmSync(path, { recursive: true, force: true });
				},
			},
		});

		const report = await scope.finalize("succeeded");
		expect(lateMutation).toBe(true);
		expect(report.ledger.verified.owned_paths_removed).toBe(true);
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 150));
		expect(lateMutation).toBe(true);
		for (const path of Object.values(fixture.owned)) {
			expect(existsSync(path)).toBe(false);
		}
	}, testTime(5_000));

	it("bounds violations without retaining an unbounded observer dump", async () => {
		const fixture = resourceFixture("bounded-violations");
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot(roots) {
				const root = roots[0] ?? {
					pid: process.pid,
					process_group_id: process.platform === "win32" ? null : process.pid,
				};
				return {
					processes: [
						{
							pid: root.pid,
							parent_pid: process.pid,
							process_group_id: root.process_group_id,
							command: "bounded",
						},
					],
					files: [],
					sockets: Array.from({ length: 1_024 }, (_, index) => ({
						pid: root.pid,
						fd: String(index),
						family: "IPv4",
						local_host: "127.0.0.1",
						local_port: 50_000 + index,
						remote_host: null,
						remote_port: null,
						state: "LISTEN",
						listening: true,
					})),
				};
			},
			async isPortReleased() {
				return true;
			},
		};
		const scope = await createReplayResourceScope({
			identity: { run_id: "resource-bounded", attempt_id: "attempt-bounded" },
			owned_paths: fixture.owned,
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-bounded-process" },
		);

		const observation = await scope.observeNow();

		expect(observation.status).toBe("violation");
		expect(observation.failure?.violations).toHaveLength(32);
		expect(scope.snapshot().violations_truncated).toBe(true);
		const serialized = JSON.stringify(scope.snapshot());
		expect(serialized).not.toContain("51023");
		await scope.finalize("failed");
	}, testTime(10_000));

	it("fails closed on observation failure, retains no private observer text, and still cleans the owned process", async () => {
		const fixture = resourceFixture("observation-failure");
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot() {
				throw new Error("private observer failure sentinel");
			},
			async isPortReleased() {
				return true;
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-observation-failure",
				attempt_id: "attempt-observation-failure",
			},
			owned_paths: fixture.owned,
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-observation-failure-process" },
		);

		const observation = await scope.observeNow();
		const report = await scope.finalize("failed");

		expect(observation).toMatchObject({
			status: "violation",
			failure: {
				code: "replay_resource_violation",
				automatic_llm_retry: false,
				violations: [
					expect.objectContaining({
						code: "resource_observation_failed",
						action: "attempt_failed",
					}),
				],
			},
		});
		expect(report.status).toBe("failed");
		expect(report.ledger.verified.process_scope_empty).toBe(true);
		expect(supervisor.snapshot("resource-observation-failure-process")).toBeUndefined();
		expect(JSON.stringify(report)).not.toContain("private observer failure sentinel");
	}, testTime(10_000));

	it("retains only a closed observation reason while preserving fail-closed cleanup", async () => {
		const fixture = resourceFixture("observation-reason");
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot() {
				throw new ReplayResourceObservationError("command_timeout");
			},
			async isPortReleased() {
				return true;
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-observation-reason",
				attempt_id: "attempt-observation-reason",
			},
			owned_paths: fixture.owned,
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-observation-reason-process" },
		);

		const observation = await scope.observeNow();
		const report = await scope.finalize("failed");

		expect(observation).toMatchObject({
			status: "violation",
			failure: {
				violations: [{
					code: "resource_observation_failed",
					action: "attempt_failed",
					observed: {
						adapter: "darwin_lsof_snapshot",
						reason: "command_timeout",
					},
				}],
			},
		});
		expect(report.status).toBe("failed");
		expect(report.cleanup).toEqual({ status: "completed", errors: [] });
		expect(report.ledger.verified.process_scope_empty).toBe(true);
		expect(supervisor.snapshot("resource-observation-reason-process")).toBeUndefined();
	}, testTime(10_000));

	it("accepts an observation before the outer budget and clears the budget timer", async () => {
		const fixture = resourceFixture("observation-outer-budget");
		let snapshotCalls = 0;
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			snapshot() {
				snapshotCalls += 1;
				if (snapshotCalls > 1) {
					return Promise.resolve({
						processes: [],
						files: [],
						sockets: [],
					});
				}
				return new Promise((resolve) => {
					setTimeout(() => {
						resolve({ processes: [], files: [], sockets: [] });
					}, 14_000);
				});
			},
			async isPortReleased() {
				return true;
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-observation-outer-budget",
				attempt_id: "attempt-observation-outer-budget",
			},
			owned_paths: fixture.owned,
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-observation-outer-budget-process" },
		);

		vi.useFakeTimers();
		try {
			const observation = scope.observeNow();
			await vi.advanceTimersByTimeAsync(14_001);
			await expect(observation).resolves.toMatchObject({
				status: "clean",
				failure: null,
			});
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}

		const report = await scope.finalize("succeeded");
		expect(report.status).toBe("completed");
		expect(report.violations).toEqual([]);
		expect(report.ledger.verified.process_scope_empty).toBe(true);
		expect(snapshotCalls).toBe(2);
		expect(
			supervisor.snapshot("resource-observation-outer-budget-process"),
		).toBeUndefined();
	}, testTime(10_000));

	it("fails closed at the observation budget and discards a late fulfilled snapshot", async () => {
		const fixture = resourceFixture("observation-budget-expired-fulfillment");
		let snapshotCalls = 0;
		let fulfillLateSnapshot!: (
			value: Awaited<ReturnType<ReplayResourceObserver["snapshot"]>>,
		) => void;
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			snapshot() {
				snapshotCalls += 1;
				if (snapshotCalls > 1) {
					return Promise.resolve({
						processes: [],
						files: [],
						sockets: [],
					});
				}
				return new Promise((resolve) => {
					fulfillLateSnapshot = resolve;
				});
			},
			async isPortReleased() {
				return true;
			},
		};
		const port = { host: "127.0.0.1", port: 41_500 };
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-observation-budget-expired-fulfillment",
				attempt_id: "attempt-observation-budget-expired-fulfillment",
			},
			owned_paths: fixture.owned,
			declared_ports: [port],
			granted_ports: [port],
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-observation-budget-expired-fulfillment-process" },
		);
		const root = scope.snapshot().ledger.observed.processes[0]!;

		vi.useFakeTimers();
		try {
			const observation = scope.observeNow();
			await vi.advanceTimersByTimeAsync(15_000);
			await expect(observation).resolves.toMatchObject({
				status: "violation",
				failure: {
					automatic_llm_retry: false,
					violations: [{
						code: "resource_observation_failed",
						action: "attempt_failed",
						observed: {
							adapter: "darwin_lsof_snapshot",
							reason: "snapshot_budget_exceeded",
						},
					}],
				},
			});
			fulfillLateSnapshot({
				processes: [{
					pid: root.pid,
					parent_pid: process.pid,
					process_group_id: root.process_group_id,
					command: "must-not-merge",
				}],
				files: [{
					pid: root.pid,
					fd: "9u",
					access: "u",
					type: "REG",
					path: "/private/must-not-merge",
				}],
				sockets: [{
					pid: root.pid,
					fd: "10u",
					family: "IPv4",
					local_host: "127.0.0.1",
					local_port: 41_501,
					remote_host: null,
					remote_port: null,
					state: "LISTEN",
					listening: true,
				}],
			});
			await Promise.resolve();
			await Promise.resolve();
			const snapshot = scope.snapshot();
			expect(snapshot.ledger.observed.processes).toEqual([
				expect.objectContaining({
					pid: root.pid,
					evidence: "continuous",
					command: "supervised_child",
				}),
			]);
			expect(
				snapshot.ledger.observed.processes.some(
					(processObservation) =>
						processObservation.command === "must-not-merge",
				),
			).toBe(false);
			expect(snapshot.ledger.observed.files).toEqual([]);
			expect(snapshot.ledger.observed.sockets).toEqual([]);
			expect(snapshot.violations).toHaveLength(1);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}

		const report = await scope.finalize("failed");
		expect(report.status).toBe("failed");
		expect(report.cleanup).toEqual({ status: "completed", errors: [] });
		expect(report.ledger.verified.process_scope_empty).toBe(true);
		expect(report.ledger.verified.owned_paths_removed).toBe(true);
		expect(report.ledger.verified.ports).toEqual([{ ...port, released: true }]);
		expect(snapshotCalls).toBe(2);
		expect(
			supervisor.snapshot(
				"resource-observation-budget-expired-fulfillment-process",
			),
		).toBeUndefined();
	}, testTime(10_000));

	it("consumes a rejection that arrives after the observation budget", async () => {
		const fixture = resourceFixture("observation-budget-expired-rejection");
		let snapshotCalls = 0;
		let rejectLateSnapshot!: (error: unknown) => void;
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			snapshot() {
				snapshotCalls += 1;
				if (snapshotCalls > 1) {
					return Promise.resolve({
						processes: [],
						files: [],
						sockets: [],
					});
				}
				return new Promise((ignoredResolve, reject) => {
					rejectLateSnapshot = reject;
				});
			},
			async isPortReleased() {
				return true;
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-observation-budget-expired-rejection",
				attempt_id: "attempt-observation-budget-expired-rejection",
			},
			owned_paths: fixture.owned,
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-observation-budget-expired-rejection-process" },
		);
		const unhandledRejections: unknown[] = [];
		const retainUnhandledRejection = (reason: unknown) => {
			unhandledRejections.push(reason);
		};
		process.on("unhandledRejection", retainUnhandledRejection);
		vi.useFakeTimers();
		try {
			const observation = scope.observeNow();
			await vi.advanceTimersByTimeAsync(15_000);
			await expect(observation).resolves.toMatchObject({
				status: "violation",
				failure: {
					violations: [{
						observed: {
							reason: "snapshot_budget_exceeded",
						},
					}],
				},
			});
			rejectLateSnapshot(new Error("private late observer rejection"));
			await Promise.resolve();
			await Promise.resolve();
			expect(scope.snapshot().violations).toHaveLength(1);
			expect(vi.getTimerCount()).toBe(0);
			vi.useRealTimers();
			await new Promise<void>((resolveImmediate) =>
				setImmediate(resolveImmediate)
			);
			expect(unhandledRejections).toEqual([]);
		} finally {
			vi.useRealTimers();
			process.off("unhandledRejection", retainUnhandledRejection);
		}

		const report = await scope.finalize("failed");
		expect(report.cleanup).toEqual({ status: "completed", errors: [] });
		expect(report.ledger.verified.process_scope_empty).toBe(true);
		expect(report.ledger.verified.owned_paths_removed).toBe(true);
		expect(snapshotCalls).toBe(2);
		expect(
			supervisor.snapshot(
				"resource-observation-budget-expired-rejection-process",
			),
		).toBeUndefined();
	}, testTime(10_000));

	it("remediation 257 treats an observed external writable file as a bounded terminating violation without deleting it", async () => {
		const fixture = resourceFixture("external-write");
		const external = join(fixture.root, "unknown-external-user-file.txt");
		writeFileSync(external, "retain unknown content\n", "utf8");
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot(roots) {
				const root = roots[0]!;
				return {
					processes: [
						{
							pid: root.pid,
							parent_pid: process.pid,
							process_group_id: root.process_group_id,
							command: "external-writer",
						},
					],
					files: [
						{
							pid: root.pid,
							fd: "7u",
							access: "u",
							type: "REG",
							path: external,
						},
					],
					sockets: [],
				};
			},
			async isPortReleased() {
				return true;
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-external-write",
				attempt_id: "attempt-external-write",
			},
			owned_paths: fixture.owned,
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		try {
			const started = await supervisor.startAsync(
				{
					command: nodeCommand(
						"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
					),
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "ready",
						timeout_ms: 2000,
					},
					output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
				},
				{ processRef: "resource-external-writer" },
			);
			expect(started.status).toBe("ready");

			const observation = await scope.observeNow();

			expect(observation).toMatchObject({
				status: "violation",
				failure: {
					code: "replay_resource_violation",
					violations: [
						expect.objectContaining({
							code: "external_writable_file",
							action: "attempt_terminated",
						}),
					],
				},
			});
			expect(scope.snapshot().ledger.observed.files).toEqual([
				expect.objectContaining({
					scope: "external",
					path: null,
					path_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
				}),
			]);
			expect(readFileSync(external, "utf8")).toBe("retain unknown content\n");
		} finally {
			await scope.finalize("cancelled");
		}
	}, testTime(10_000));

	it("publishes the finalization promise before a synchronous observer reenters finalize", async () => {
		const fixture = resourceFixture("reentrant-finalize");
		let scope: ReplayResourceScope;
		let reentrantRequested = false;
		let reentrantFinalization: Promise<unknown> | undefined;
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot() {
				if (!reentrantRequested) {
					reentrantRequested = true;
					reentrantFinalization = scope.finalize("cancelled");
				}
				return { processes: [], files: [], sockets: [] };
			},
			async isPortReleased() {
				return true;
			},
		};
		scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-reentrant-finalize",
				attempt_id: "attempt-reentrant-finalize",
			},
			owned_paths: fixture.owned,
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-reentrant-finalize-process" },
		);

		const first = scope.finalize("succeeded");
		const report = await first;
		const reentrantReport = await reentrantFinalization;

		expect(reentrantFinalization).toBe(first);
		expect(reentrantReport).toBe(report);
		expect(report.outcome).toBe("succeeded");
		expect(report.ledger.verified.process_scope_empty).toBe(true);
		expect(supervisor.snapshot("resource-reentrant-finalize-process")).toBeUndefined();
	}, testTime(10_000));

	it("accepts a run-15-shaped loopback pair only with its exact granted listener in the same snapshot", async () => {
		const grantedPort = 43_100;
		const clientPort = 53_100;
		const fixture = resourceFixture("accepted-loopback-snapshot");
		let snapshotCalls = 0;
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot(roots) {
				snapshotCalls += 1;
				const root = roots[0];
				if (!root) throw new Error("Expected one supervised root process.");
				return {
					processes: [{
						pid: root.pid,
						parent_pid: process.pid,
						process_group_id: root.process_group_id,
						command: "accepted-loopback",
					}],
					files: [],
					sockets: [
						{
							pid: root.pid,
							fd: "4",
							family: "IPv4",
							local_host: "127.0.0.1",
							local_port: grantedPort,
							remote_host: null,
							remote_port: null,
							state: "LISTEN",
							listening: true,
						},
						{
							pid: root.pid,
							fd: "5",
							family: "IPv4",
							local_host: "127.0.0.1",
							local_port: grantedPort,
							remote_host: "127.0.0.1",
							remote_port: clientPort,
							state: "ESTABLISHED",
							listening: false,
						},
						{
							pid: root.pid,
							fd: "6",
							family: "IPv4",
							local_host: "127.0.0.1",
							local_port: clientPort,
							remote_host: "127.0.0.1",
							remote_port: grantedPort,
							state: "ESTABLISHED",
							listening: false,
						},
					],
				};
			},
			async isPortReleased() {
				return true;
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-accepted-loopback-snapshot",
				attempt_id: "attempt-accepted-loopback-snapshot",
			},
			owned_paths: fixture.owned,
			declared_ports: [{ host: "127.0.0.1", port: grantedPort }],
			granted_ports: [{ host: "127.0.0.1", port: grantedPort }],
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-accepted-loopback-snapshot" },
		);

		const observation = await scope.observeNow();

		expect(snapshotCalls).toBe(1);
		expect(observation).toEqual({ status: "clean", failure: null });
		expect(scope.snapshot().ledger.observed.sockets).toHaveLength(3);
		const report = await scope.finalize("succeeded");
		expect(report.status).toBe("completed");
		expect(report.violations).toEqual([]);
		expect(report.ledger.verified.process_scope_empty).toBe(true);
	});

	it("rejects a local/granted connected socket without a matching listener in the same snapshot", async () => {
		const grantedPort = 43_200;
		const clientPort = 53_200;
		const fixture = resourceFixture("accepted-loopback-missing-listener");
		const observer: ReplayResourceObserver = {
			capabilityReport: darwinReplayResourceCapabilityReport,
			async snapshot(roots) {
				const root = roots[0];
				if (!root) throw new Error("Expected one supervised root process.");
				return {
					processes: [{
						pid: root.pid,
						parent_pid: process.pid,
						process_group_id: root.process_group_id,
						command: "accepted-loopback-missing-listener",
					}],
					files: [],
					sockets: [{
						pid: root.pid,
						fd: "5",
						family: "IPv4",
						local_host: "127.0.0.1",
						local_port: grantedPort,
						remote_host: "127.0.0.1",
						remote_port: clientPort,
						state: "ESTABLISHED",
						listening: false,
					}],
				};
			},
			async isPortReleased() {
				return true;
			},
		};
		const scope = await createReplayResourceScope({
			identity: {
				run_id: "resource-accepted-loopback-missing-listener",
				attempt_id: "attempt-accepted-loopback-missing-listener",
			},
			owned_paths: fixture.owned,
			declared_ports: [{ host: "127.0.0.1", port: grantedPort }],
			granted_ports: [{ host: "127.0.0.1", port: grantedPort }],
			observer,
		});
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 2000,
			killGraceMs: 50,
			spawnObserver: scope.createProcessSpawnObserver(),
		});
		await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);",
				),
				mode: "background",
				readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef: "resource-accepted-loopback-missing-listener" },
		);

		const observation = await scope.observeNow();

		expect(observation).toMatchObject({
			status: "violation",
			failure: {
				violations: [{
					code: "network_not_granted",
					observed: { host: "127.0.0.1", port: clientPort },
				}],
			},
		});
		const report = await scope.finalize("failed");
		expect(report.cleanup).toEqual({ status: "completed", errors: [] });
		expect(report.ledger.verified.process_scope_empty).toBe(true);
	}, testTime(10_000));
});

describe.skipIf(process.platform !== "darwin")(
	"RESOURCE-001 real Darwin process and port lifecycle",
	() => {
		it("allows a granted listener, observes a descendant, and removes a background process group on success", async () => {
			const port = await freeTcpPort();
			const fixture = resourceFixture("allowed-listener");
			const observer = new DarwinReplayResourceObserver();
			const scope = await createReplayResourceScope({
				identity: { run_id: "resource-allowed", attempt_id: "attempt-allowed" },
				owned_paths: fixture.owned,
				declared_ports: [{ host: "127.0.0.1", port }],
				granted_ports: [{ host: "127.0.0.1", port }],
				observer,
			});
			const supervisor = new ShellProcessSupervisor({
				defaultReadinessTimeoutMs: 3000,
				killGraceMs: 100,
				spawnObserver: scope.createProcessSpawnObserver(),
			});
			writeFileSync(
				join(fixture.owned.workspace, "held-open.txt"),
				"held open during observation\n",
				"utf8",
			);
			const childScript = [
				"const fs = require('node:fs');",
				"const heldFile = fs.openSync('held-open.txt', 'r');",
				"const net = require('node:net');",
				`const server = net.createServer(); server.listen(${port}, '127.0.0.1');`,
				"setInterval(() => { void heldFile; }, 1000);",
			].join(" ");
			const parentScript = [
				"const { spawn } = require('node:child_process');",
				`const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
				"process.stdout.write(`child:${child.pid}\\n`);",
				"setInterval(() => undefined, 1000);",
			].join(" ");

			const started = await supervisor.startAsync(
				{
					command: nodeCommand(parentScript),
					cwd: fixture.owned.workspace,
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "child:[0-9]+",
						timeout_ms: 3000,
					},
					output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
				},
				{ processRef: "resource-allowed-background" },
			);
			expect(started.status).toBe("ready");
			await waitForCondition(asyncCondition(() => observer.isPortReleased("127.0.0.1", port).then((released) => !released)), 3000);

			const observation = await scope.observeNow();
			const rootPid = scope.snapshot().ledger.observed.processes.find((entry) => entry.role === "captain")?.pid;
			expect(observation.status).toBe("clean");
			expect(scope.snapshot().ledger.observed.sockets).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						local_host: "127.0.0.1",
						local_port: port,
						listening: true,
					}),
				]),
			);
			expect(scope.snapshot().ledger.observed.processes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						role: "descendant",
						parent_pid: expect.any(Number),
						process_group_id: rootPid,
					}),
				]),
			);
			expect(scope.snapshot().ledger.observed.files).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						scope: "workspace",
						path: "held-open.txt",
						path_hash: null,
						evidence: "snapshot",
					}),
				]),
			);

			const report = await scope.finalize("succeeded");
			expect(report.status).toBe("completed");
			expect(report.violations).toEqual([]);
			expect(report.ledger.verified.process_scope_empty).toBe(true);
			expect(report.ledger.observed.processes).not.toEqual(
				expect.arrayContaining([
					expect.objectContaining({ status: "running" }),
				]),
			);
			expect(parseReplayResourceFinalReport(report)).toEqual(report);
			expect(report.ledger.verified.ports).toEqual([
				{ host: "127.0.0.1", port, released: true },
			]);
			expect(await observer.isPortReleased("127.0.0.1", port)).toBe(true);
			expect(supervisor.snapshot("resource-allowed-background")).toBeUndefined();
			expect(rootPid).toEqual(expect.any(Number));
		}, testTime(15_000));

		it("allows and cleans a real granted listener with both loopback connection endpoints held open", async () => {
			const port = await freeTcpPort();
			const fixture = resourceFixture("accepted-loopback-darwin");
			const observer = new DarwinReplayResourceObserver();
			const scope = await createReplayResourceScope({
				identity: {
					run_id: "resource-accepted-loopback-darwin",
					attempt_id: "attempt-accepted-loopback-darwin",
				},
				owned_paths: fixture.owned,
				declared_ports: [{ host: "127.0.0.1", port }],
				granted_ports: [{ host: "127.0.0.1", port }],
				observer,
			});
			const supervisor = new ShellProcessSupervisor({
				defaultReadinessTimeoutMs: 3000,
				killGraceMs: 100,
				spawnObserver: scope.createProcessSpawnObserver(),
			});
			const script = [
				"const net = require('node:net');",
				"const accepted = new Set();",
				"const server = net.createServer((socket) => { accepted.add(socket); socket.on('close', () => accepted.delete(socket)); });",
				`server.listen(${port}, '127.0.0.1', () => {`,
				`  const client = net.createConnection({ host: '127.0.0.1', port: ${port} }, () => process.stdout.write('ready\\n'));`,
				"  client.on('error', () => process.exit(2));",
				"});",
				"setInterval(() => { void accepted.size; }, 1000);",
			].join(" ");
			const processRef = "resource-accepted-loopback-darwin";
			const started = await supervisor.startAsync(
				{
					command: nodeCommand(script),
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "ready",
						timeout_ms: 3000,
					},
					output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
				},
				{ processRef },
			);
			expect(started.status).toBe("ready");
			const root = scope
				.snapshot()
				.ledger.observed.processes.find((entry) => entry.process_ref === processRef);
			expect(root).toEqual(expect.objectContaining({ pid: expect.any(Number) }));
			if (!root) throw new Error("Expected the supervised root process.");
			await waitForCondition(
				asyncCondition(async () => {
					const raw = await observer.snapshot([{
						pid: root.pid,
						process_group_id: root.process_group_id,
					}]);
					return (
						raw.sockets.some((socket) => socket.listening && socket.local_port === port) &&
						raw.sockets.some((socket) => !socket.listening && socket.local_port === port) &&
						raw.sockets.some((socket) => !socket.listening && socket.remote_port === port)
					);
				}),
				3000,
			);

			const observation = await scope.observeNow();
			const sockets = scope.snapshot().ledger.observed.sockets;

			expect(observation).toEqual({ status: "clean", failure: null });
			expect(sockets.some((socket) => socket.listening && socket.local_port === port)).toBe(true);
			expect(sockets.some((socket) => !socket.listening && socket.local_port === port)).toBe(true);
			expect(sockets.some((socket) => !socket.listening && socket.remote_port === port)).toBe(true);
			const report = await scope.finalize("succeeded");
			expect(report.status).toBe("completed");
			expect(report.violations).toEqual([]);
			expect(report.ledger.verified.process_scope_empty).toBe(true);
			expect(report.ledger.verified.ports).toEqual([
				{ host: "127.0.0.1", port, released: true },
			]);
			expect(supervisor.snapshot(processRef)).toBeUndefined();
		}, testTime(15_000));

		it("observes and cleans a listener descendant after its registered root exits and it is reparented", async () => {
			const port = await freeTcpPort();
			const fixture = resourceFixture("reparented-listener");
			const observer = new DarwinReplayResourceObserver();
			const scope = await createReplayResourceScope({
				identity: {
					run_id: "resource-reparented",
					attempt_id: "attempt-reparented",
				},
				owned_paths: fixture.owned,
				declared_ports: [{ host: "127.0.0.1", port }],
				granted_ports: [{ host: "127.0.0.1", port }],
				observer,
			});
			const supervisor = new ShellProcessSupervisor({
				defaultReadinessTimeoutMs: 3000,
				killGraceMs: 100,
				spawnObserver: scope.createProcessSpawnObserver(),
			});
			const childScript = [
				"const net = require('node:net');",
				`net.createServer().listen(${port}, '127.0.0.1');`,
				"setInterval(() => undefined, 1000);",
			].join(" ");
			const parentScript = [
				"const { spawn } = require('node:child_process');",
				`const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
				"process.stdout.write(`child:${child.pid}\\n`);",
				"setTimeout(() => process.exit(0), 100);",
			].join(" ");
			const processRef = "resource-reparented-listener";

			const started = await supervisor.startAsync(
				{
					command: nodeCommand(parentScript),
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "child:[0-9]+",
						timeout_ms: 3000,
					},
					output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
				},
				{ processRef },
			);
			const childPid = Number(/child:(\d+)/.exec(started.stdout.text)?.[1]);
			const rootPid = scope
				.snapshot()
				.ledger.observed.processes.find((entry) => entry.role === "captain")?.pid;
			expect(childPid).toEqual(expect.any(Number));
			expect(rootPid).toEqual(expect.any(Number));
			await waitForCondition(
				() => supervisor.snapshot(processRef)?.status === "exited",
				3000,
			);
			await waitForCondition(
				asyncCondition(() =>
					observer
						.isPortReleased("127.0.0.1", port)
						.then((released) => !released),
				),
				3000,
			);

			const observation = await scope.observeNow();

			expect(observation.status).toBe("clean");
			expect(scope.snapshot().ledger.observed.processes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						pid: childPid,
						role: "descendant",
						process_group_id: rootPid,
						evidence: "snapshot",
					}),
				]),
			);
			expect(scope.snapshot().ledger.observed.sockets).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						pid: childPid,
						local_port: port,
						listening: true,
					}),
				]),
			);

			const report = await scope.finalize("succeeded");
			expect(report.status).toBe("completed");
			expect(report.ledger.verified.process_scope_empty).toBe(true);
			expect(await observer.isPortReleased("127.0.0.1", port)).toBe(true);
			expect(supervisor.snapshot(processRef)).toBeUndefined();
		}, testTime(15_000));

		it("terminates the complete supervised group for a wrong listener and returns a no-retry failure", async () => {
			const grantedPort = await freeTcpPort();
			const wrongPort = await freeTcpPort();
			const fixture = resourceFixture("wrong-listener");
			const observer = new DarwinReplayResourceObserver();
			const scope = await createReplayResourceScope({
				identity: { run_id: "resource-wrong", attempt_id: "attempt-wrong" },
				owned_paths: fixture.owned,
				declared_ports: [{ host: "127.0.0.1", port: grantedPort }],
				granted_ports: [{ host: "127.0.0.1", port: grantedPort }],
				observer,
			});
			const supervisor = new ShellProcessSupervisor({
				defaultReadinessTimeoutMs: 3000,
				killGraceMs: 100,
				spawnObserver: scope.createProcessSpawnObserver(),
			});
			const started = await supervisor.startAsync(
				{
					command: nodeCommand(
						`const net = require('node:net'); const server = net.createServer(); server.listen(${wrongPort}, '127.0.0.1', () => process.stdout.write('ready\\n')); setInterval(() => undefined, 1000);`,
					),
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "ready",
						timeout_ms: 3000,
					},
					output_limit: { max_stdout_bytes: 4096, max_stderr_bytes: 4096 },
				},
				{ processRef: "resource-wrong-listener" },
			);
			expect(started.status).toBe("ready");

			const observation = await scope.observeNow();

			expect(observation).toMatchObject({
				status: "violation",
				failure: {
					code: "replay_resource_violation",
					automatic_llm_retry: false,
					violations: [
						expect.objectContaining({
							code: "port_not_granted",
							action: "attempt_terminated",
						}),
					],
				},
			});
			expect(await observer.isPortReleased("127.0.0.1", wrongPort)).toBe(true);
			expect(await observer.isPortReleased("127.0.0.1", grantedPort)).toBe(true);

			const report = await scope.finalize("failed");
			expect(report.status).toBe("failed");
			expect(report.automatic_llm_retry).toBe(false);
			expect(report.violations).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ code: "port_not_granted" }),
				]),
			);
			expect(report.ledger.verified.process_scope_empty).toBe(true);
			expect(supervisor.snapshot("resource-wrong-listener")).toBeUndefined();
		}, testTime(15_000));

		it("terminates a supervised child with an observed disallowed network connection and disables automatic retry", async () => {
			const grantedPort = await freeTcpPort();
			const acceptedSockets = new Set<Socket>();
			const target = createServer((socket) => {
				acceptedSockets.add(socket);
				socket.on("close", () => acceptedSockets.delete(socket));
			});
			let scope: ReplayResourceScope | undefined;
			try {
				await new Promise<void>((resolvePromise, rejectPromise) => {
					target.once("error", rejectPromise);
					target.listen(0, "127.0.0.1", () => resolvePromise());
				});
				const address = target.address();
				if (!address || typeof address === "string") {
					throw new Error("Expected exact loopback listener identity.");
				}
				const disallowedPort = address.port;
				const fixture = resourceFixture("disallowed-connection");
				const observer = new DarwinReplayResourceObserver();
				scope = await createReplayResourceScope({
					identity: {
						run_id: "resource-disallowed-network",
						attempt_id: "attempt-disallowed-network",
					},
					owned_paths: fixture.owned,
					declared_ports: [{ host: "127.0.0.1", port: grantedPort }],
					granted_ports: [{ host: "127.0.0.1", port: grantedPort }],
					observer,
				});
				const supervisor = new ShellProcessSupervisor({
					defaultReadinessTimeoutMs: 3000,
					killGraceMs: 100,
					spawnObserver: scope.createProcessSpawnObserver(),
				});
				const processRef = "resource-disallowed-network-child";
				const started = await supervisor.startAsync(
					{
						command: nodeCommand(
							`const net = require('node:net'); const socket = net.createConnection({ host: '127.0.0.1', port: ${disallowedPort} }, () => process.stdout.write('ready\\n')); socket.on('error', () => process.exit(2)); setInterval(() => undefined, 1000);`,
						),
						mode: "background",
						readiness: {
							kind: "stdout_regex",
							pattern: "ready",
							timeout_ms: 3000,
						},
						output_limit: {
							max_stdout_bytes: 4096,
							max_stderr_bytes: 4096,
						},
					},
					{ processRef },
				);
				expect(started.status).toBe("ready");
				const rootProcess = scope.snapshot().ledger.observed.processes.find(
					(processObservation) => processObservation.process_ref === processRef,
				);
				expect(rootProcess?.pid).toBeGreaterThan(0);

				const observation = await scope.observeNow();
				expect(observation).toMatchObject({
					status: "violation",
					failure: {
						code: "replay_resource_violation",
						automatic_llm_retry: false,
						violations: [
							expect.objectContaining({
								code: "network_not_granted",
								action: "attempt_terminated",
								observed: {
									host: "127.0.0.1",
									port: disallowedPort,
									pid: rootProcess?.pid,
								},
							}),
						],
					},
				});
				const report = await scope.finalize("failed");
				expect(report.status).toBe("failed");
				expect(report.automatic_llm_retry).toBe(false);
				expect(report.ledger.verified.process_scope_empty).toBe(true);
				expect(supervisor.snapshot(processRef)).toBeUndefined();
			} finally {
				await scope?.finalize("cancelled");
				for (const socket of acceptedSockets) socket.destroy();
				await new Promise<void>((resolvePromise) => {
					if (!target.listening) resolvePromise();
					else target.close(() => resolvePromise());
				});
			}
		}, testTime(15_000));

		it.each([
			["succeeded", "process.stdout.write('ok')", undefined],
			["failed", "process.exit(7)", undefined],
			["timed_out", "setInterval(() => undefined, 1000)", 30],
		] as const)(
			"cleans a real foreground process after %s",
			async (outcome, script, timeoutMs) => {
				const fixture = resourceFixture(`foreground-${outcome}`);
				const scope = await createReplayResourceScope({
					identity: { run_id: `resource-${outcome}`, attempt_id: `attempt-${outcome}` },
					owned_paths: fixture.owned,
					observer: new DarwinReplayResourceObserver(),
				});
				const supervisor = new ShellProcessSupervisor({
					killGraceMs: 50,
					spawnObserver: scope.createProcessSpawnObserver(),
				});
				const result = await supervisor.runForeground({
					command: nodeCommand(script),
					mode: "foreground",
					...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
					output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
				});
				if (outcome === "timed_out") expect(result.timed_out).toBe(true);

				const report = await scope.finalize(outcome);
				expect(report.ledger.verified.process_scope_empty).toBe(true);
				expect(report.outcome).toBe(outcome);
			},
			testTime(10_000),
		);

		it("cleans a real ready process on cancellation", async () => {
			const fixture = resourceFixture("cancelled");
			const scope = await createReplayResourceScope({
				identity: { run_id: "resource-cancelled", attempt_id: "attempt-cancelled" },
				owned_paths: fixture.owned,
				observer: new DarwinReplayResourceObserver(),
			});
			const supervisor = new ShellProcessSupervisor({
				defaultReadinessTimeoutMs: 2000,
				killGraceMs: 50,
				spawnObserver: scope.createProcessSpawnObserver(),
			});
			await supervisor.startAsync(
				{
					command: nodeCommand("process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);"),
					mode: "background",
					readiness: { kind: "stdout_regex", pattern: "ready", timeout_ms: 2000 },
					output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
				},
				{ processRef: "resource-cancelled-process" },
			);

			const report = await scope.finalize("cancelled");
			expect(report.outcome).toBe("cancelled");
			expect(report.ledger.verified.process_scope_empty).toBe(true);
			expect(supervisor.snapshot("resource-cancelled-process")).toBeUndefined();
		}, testTime(10_000));
	},
);

function resourceFixture(label: string): {
	root: string;
	protected: string;
	owned: ReplayResourceOwnedPaths;
} {
	const root = mkdtempSync(join(tmpdir(), `nimblings-resource-001-${label}-`));
	temporaryRoots.push(root);
	const protectedRoot = join(root, "protected");
	mkdirSync(protectedRoot, { recursive: true });
	return {
		root,
		protected: protectedRoot,
		owned: {
			workspace: join(root, "workspace"),
			session: join(root, "session"),
			home: join(root, "home"),
			tmpdir: join(root, "tmp"),
		},
	};
}

function asyncCondition(check: () => Promise<boolean>): () => boolean {
	let value = false;
	let pending = false;
	let failure: unknown;
	return () => {
		if (failure) throw failure;
		if (!value && !pending) {
			pending = true;
			void check().then(
				(next) => { value = next; },
				(error: unknown) => { failure = error; },
			).finally(() => { pending = false; });
		}
		return value;
	};
}

async function createReplayResourceScope(
	input: CreateReplayResourceScopeInput,
): Promise<ReplayResourceScope> {
	const scope = await createReplayResourceScopeUntracked(input);
	activeScopes.push(scope);
	return scope;
}


it("records the failed manifest operation without changing its cleanup verdict", async () => {
 const fixture = resourceFixture("manifest-failure-diagnostics");
 const scope = await createReplayResourceScope({
  identity: { run_id: "manifest-failure-diagnostics", attempt_id: "attempt-01" }, owned_paths: fixture.owned,
 });
 const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
 try {
  rmSync(fixture.owned.workspace, { recursive: true });
  writeFileSync(fixture.owned.workspace, "workspace is no longer a directory");
  const report = await scope.finalize("succeeded");
  expect(report.cleanup.errors).toEqual([{ component: "manifest", path_kind: null, code: "manifest_capture_failed" }]);
  const entry = warn.mock.calls.map(([line]) => String(line)).find(line => line.startsWith("[replay-manifest-capture] "));
  expect(entry).toBeDefined();
  const diagnostic = JSON.parse(entry!.slice("[replay-manifest-capture] ".length));
  expect(diagnostic).toMatchObject({ run_id: "manifest-failure-diagnostics", attempt_id: "attempt-01", reason: "capture_threw", failed: { phase: "readdir", target_path: fixture.owned.workspace } });
  expect(diagnostic.failed.error).toContain("ENOTDIR");
  expect(diagnostic.elapsed_ms).toBeGreaterThanOrEqual(0);
  expect(diagnostic.pid).toBe(process.pid);
 } finally { warn.mockRestore(); }
});


it("observes a pending file and Git process at the unchanged budget without settling them", async () => {
 vi.useFakeTimers();
 const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
 const diagnostic = new ReplayManifestCaptureDiagnostics({ run_id: "pending-manifest", attempt_id: "attempt-01" });
 const endFile = diagnostic.begin("readFile", "/owned/pending.txt");
 const endGit = diagnostic.begin("git", "/owned/repository", { process_id: 4321, command: ["git", "ls-files", "-z"] });
 const stop = diagnostic.watchBudget(5_000);
 try {
  await vi.advanceTimersByTimeAsync(4_999); expect(warn).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(warn).toHaveBeenCalledTimes(1);
  const snapshot = JSON.parse(String(warn.mock.calls[0]![0]).slice("[replay-manifest-capture] ".length));
  expect(snapshot).toMatchObject({ reason: "budget_elapsed", elapsed_ms: 5_000, pending_count: 2 });
  expect(snapshot.pending).toEqual([
   expect.objectContaining({ phase: "readFile", target_path: "/owned/pending.txt", elapsed_ms: 5_000 }),
   expect.objectContaining({ phase: "git", process_id: 4321, command: ["git", "ls-files", "-z"], elapsed_ms: 5_000 }),
  ]);
  // The observation neither removes pending work nor repeats the capture.
  await vi.advanceTimersByTimeAsync(5_000); expect(warn).toHaveBeenCalledTimes(1);
 } finally { endFile(); endGit(); stop(); warn.mockRestore(); vi.useRealTimers(); }
});

it("keeps ordered manifest entries identical with diagnostics enabled and stays silent on success", async () => {
 const fixture = resourceFixture("manifest-identical");
 mkdirSync(fixture.owned.workspace, { recursive: true });
 writeFileSync(join(fixture.owned.workspace, "file.txt"), "unchanged digest");
 const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
 const diagnostic = new ReplayManifestCaptureDiagnostics({ run_id: "manifest-identical", attempt_id: "attempt-01" });
 const stop = diagnostic.watchBudget(5_000);
 try {
  const before = await captureReplayResourceManifest(fixture.owned.workspace);
  const after = await captureReplayResourceManifest(fixture.owned.workspace, diagnostic);
  expect([...after]).toEqual([...before]); expect(warn).not.toHaveBeenCalled();
 } finally { stop(); warn.mockRestore(); }
});

it("completes a slow manifest read without turning the diagnostic threshold into cleanup failure", async () => {
	const fixture = resourceFixture("manifest-slow-read");
	const scope = await createReplayResourceScope({
		identity: { run_id: "manifest-slow-read", attempt_id: "attempt-01" }, owned_paths: fixture.owned,
	});
	const packageRoot = join(fixture.owned.workspace, "node_modules", "playwright-core");
	mkdirSync(packageRoot, { recursive: true });
	const slowFile = join(packageRoot, "bundle.js");
	writeFileSync(slowFile, "tool dependency or model-created file");
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const measure = ReplayManifestCaptureDiagnostics.prototype.measure;
	let delayedReads = 0;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const inject = vi.spyOn(ReplayManifestCaptureDiagnostics.prototype, "measure").mockImplementation(
		async function<T>(this: ReplayManifestCaptureDiagnostics, phase: string, path: string, read: () => Promise<T>, ignoreMissing = false): Promise<T> {
			return measure.call(this, phase, path, async () => {
				if (phase === "readFile" && path === slowFile) {
					delayedReads++;
					await vi.advanceTimersByTimeAsync(5_001);
				}
				return read();
			}, ignoreMissing) as Promise<T>;
		},
	);
	try {
		const report = await scope.finalize("succeeded");
		expect(delayedReads).toBe(1);
		expect(warn.mock.calls.some(([line]) => String(line).includes('"reason":"budget_elapsed"'))).toBe(true);
		expect(report.cleanup.errors).toEqual([]);
		expect(report.ledger.observed.workspace_changes).toContainEqual({ path: "node_modules/playwright-core/bundle.js", change: "created" });
	} finally { inject.mockRestore(); warn.mockRestore(); vi.useRealTimers(); }
});

it("excludes only unchanged provision inventory from content hashing and reports its provenance", async () => {
	const fixture = resourceFixture("manifest-provision-inventory");
	const scope = await createReplayResourceScope({ identity: { run_id: "manifest-provision-inventory", attempt_id: "attempt-01" }, owned_paths: fixture.owned });
	const packageRoot = join(fixture.owned.workspace, "node_modules", "playwright-core");
	mkdirSync(packageRoot, { recursive: true });
	const dependency = "node_modules/playwright-core/bundle.js";
	writeFileSync(join(fixture.owned.workspace, dependency), "large injected bundle");
	await scope.registerWorkspaceToolDependencies([{ path: dependency, producer: "project_playwright", source_package: "playwright-core", source_version: "1.60.0", reason: "tool_provisioned_dependency" }]);
	// Neither a child of an injected package nor a sibling package inherits its origin.
	writeFileSync(join(packageRoot, "model-added.js"), "model output");
	mkdirSync(join(fixture.owned.workspace, "node_modules", "model-package"));
	writeFileSync(join(fixture.owned.workspace, "node_modules", "model-package", "index.js"), "installed by model");
	const reads: string[] = [];
	const measure = ReplayManifestCaptureDiagnostics.prototype.measure;
	const inject = vi.spyOn(ReplayManifestCaptureDiagnostics.prototype, "measure").mockImplementation(
		async function<T>(this: ReplayManifestCaptureDiagnostics, phase: string, path: string, read: () => Promise<T>, ignoreMissing = false): Promise<T> {
			if (phase === "readFile") reads.push(path);
			if (phase === "readFile" && path === join(fixture.owned.workspace, dependency)) throw new Error("slow injected dependency must not be read");
			return measure.call(this, phase, path, read, ignoreMissing) as Promise<T>;
		},
	);
	try {
		const report = parseReplayResourceFinalReport(await scope.finalize("succeeded"));
		expect(report.cleanup.errors).toEqual([]);
		expect(reads).toEqual([
			join(fixture.owned.workspace, "node_modules/model-package/index.js"),
			join(packageRoot, "model-added.js"),
		]);
		expect(report.ledger.observed.workspace_changes).not.toContainEqual(expect.objectContaining({ path: dependency }));
		expect(report.ledger.observed.workspace_changes).toEqual(expect.arrayContaining([
			{ path: "node_modules/playwright-core/model-added.js", change: "created" },
			{ path: "node_modules/model-package/index.js", change: "created" },
		]));
		expect(report.ledger.observed.workspace_tool_dependencies).toEqual([expect.objectContaining({ path: dependency, source_package: "playwright-core", source_version: "1.60.0", producer: "project_playwright", reason: "tool_provisioned_dependency", status: "unchanged", content_hash_excluded: true, fingerprint: expect.objectContaining({ kind: "file", ctime_ns: expect.any(String) }) })]);
	} finally { inject.mockRestore(); }
});

it.each(["same-length edit", "replace", "delete", "symlink"] as const)("reports a provisioned dependency after %s instead of hiding the path", async change => {
	const fixture = resourceFixture(`manifest-tool-${change.replaceAll(" ", "-")}`);
	const scope = await createReplayResourceScope({ identity: { run_id: "manifest-tool-change", attempt_id: "attempt-01" }, owned_paths: fixture.owned });
	const path = join(fixture.owned.workspace, "injected.js");
	writeFileSync(path, "old");
	await scope.registerWorkspaceToolDependencies([{ path: "injected.js", producer: "project_playwright", source_package: "playwright-core", source_version: "1.60.0", reason: "tool_provisioned_dependency" }]);
	if (change === "same-length edit") {
		const { statSync, utimesSync } = await import("node:fs");
		const previous = statSync(path);
		writeFileSync(path, "new");
		utimesSync(path, previous.atime, previous.mtime);
	} else {
		const { renameSync } = await import("node:fs");
		// Keep the old inode alive so replacement cannot reuse it.
		renameSync(path, join(fixture.owned.workspace, "old-injected.js"));
		if (change === "replace") writeFileSync(path, "old");
		if (change === "symlink") symlinkSync("old-injected.js", path);
	}
	const report = await scope.finalize("succeeded");
	expect(report.cleanup.errors).toEqual([]);
	const expected = change === "delete" ? "deleted" : "modified";
	expect(report.ledger.observed.workspace_changes).toContainEqual({ path: "injected.js", change: expected });
	expect(report.ledger.observed.workspace_tool_dependencies).toEqual([expect.objectContaining({ path: "injected.js", status: expected, content_hash_excluded: false })]);
});

it("keeps protected-root hashing active when the same path is provisioned in the workspace", async () => {
	const fixture = resourceFixture("manifest-protected-inventory");
	const scope = await createReplayResourceScope({ identity: { run_id: "manifest-protected-inventory", attempt_id: "attempt-01" }, owned_paths: fixture.owned, protected_roots: [{ root_id: "protected", path: fixture.protected }] });
	writeFileSync(join(fixture.owned.workspace, "bundle.js"), "tool");
	await scope.registerWorkspaceToolDependencies([{ path: "bundle.js", producer: "project_playwright", source_package: "playwright-core", source_version: "1.60.0", reason: "tool_provisioned_dependency" }]);
	writeFileSync(join(fixture.protected, "bundle.js"), "external write");
	const report = await scope.finalize("succeeded");
	expect(report.violations).toContainEqual(expect.objectContaining({ code: "protected_root_changed" }));
	expect(report.ledger.observed.protected_root_changes).toEqual([{ root_id: "protected", path: "bundle.js", change: "created" }]);
});

it("still fails the entry limit when provisioned files skip hashing", async () => {
	const fixture = resourceFixture("manifest-tool-entry-limit");
	const scope = await createReplayResourceScope({ identity: { run_id: "manifest-tool-entry-limit", attempt_id: "attempt-01" }, owned_paths: fixture.owned });
	const inputs = Array.from({ length: 8_192 }, (_, index) => ({ path: `tool-${index}.js`, producer: "project_playwright" as const, source_package: "playwright-core" as const, source_version: "1.60.0", reason: "tool_provisioned_dependency" as const }));
	for (const entry of inputs) writeFileSync(join(fixture.owned.workspace, entry.path), "tool");
	await scope.registerWorkspaceToolDependencies(inputs);
	writeFileSync(join(fixture.owned.workspace, "model.js"), "model");
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const report = await scope.finalize("succeeded");
		expect(report.cleanup.errors).toContainEqual({ component: "manifest", path_kind: null, code: "manifest_capture_failed" });
		expect(warn.mock.calls.some(([line]) => String(line).includes("entry limit exceeded"))).toBe(true);
	} finally { warn.mockRestore(); }
});

it("fails a changed dependency's actual read error instead of applying its former exclusion", async () => {
	const fixture = resourceFixture("manifest-tool-read-error");
	const scope = await createReplayResourceScope({ identity: { run_id: "manifest-tool-read-error", attempt_id: "attempt-01" }, owned_paths: fixture.owned });
	const path = join(fixture.owned.workspace, "tool.js");
	writeFileSync(path, "original");
	await scope.registerWorkspaceToolDependencies([{ path: "tool.js", producer: "project_playwright", source_package: "playwright-core", source_version: "1.60.0", reason: "tool_provisioned_dependency" }]);
	writeFileSync(path, "changed content");
	const measure = ReplayManifestCaptureDiagnostics.prototype.measure;
	const inject = vi.spyOn(ReplayManifestCaptureDiagnostics.prototype, "measure").mockImplementation(
		async function<T>(this: ReplayManifestCaptureDiagnostics, phase: string, target: string, read: () => Promise<T>, ignoreMissing = false): Promise<T> {
			if (phase === "readFile" && target === path) throw new Error("injected EIO");
			return measure.call(this, phase, target, read, ignoreMissing) as Promise<T>;
		},
	);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const report = await scope.finalize("succeeded");
		expect(report.cleanup.errors).toEqual([{ component: "manifest", path_kind: null, code: "manifest_capture_failed" }]);
		expect(report.ledger.observed.workspace_tool_dependencies).toEqual([expect.objectContaining({ path: "tool.js", status: "modified", content_hash_excluded: false })]);
	} finally { inject.mockRestore(); warn.mockRestore(); }
});

it("keeps model files visible when many registered dependencies change", async () => {
	const fixture = resourceFixture("manifest-tool-change-budget");
	const scope = await createReplayResourceScope({ identity: { run_id: "manifest-tool-change-budget", attempt_id: "attempt-01" }, owned_paths: fixture.owned });
	const inputs = Array.from({ length: 513 }, (_, index) => ({ path: `dependency-${index}.js`, producer: "project_playwright" as const, source_package: "playwright-core" as const, source_version: "1.60.0", reason: "tool_provisioned_dependency" as const }));
	for (const entry of inputs) writeFileSync(join(fixture.owned.workspace, entry.path), "original");
	await scope.registerWorkspaceToolDependencies(inputs);
	for (const entry of inputs) writeFileSync(join(fixture.owned.workspace, entry.path), "changed dependency");
	writeFileSync(join(fixture.owned.workspace, "z-model.js"), "model output");
	const report = await scope.finalize("succeeded");
	expect(report.cleanup.errors).toEqual([]);
	expect(report.ledger.observed.workspace_changes).toContainEqual({ path: "z-model.js", change: "created" });
	expect(report.ledger.observed.workspace_tool_dependencies?.filter(entry => entry.status === "modified")).toHaveLength(513);
});
