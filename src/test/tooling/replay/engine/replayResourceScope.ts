import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type {
	ProcessSupervisorObservedChild,
	ProcessSupervisorSpawnObserver,
} from "../../../../tools/shell/processSupervisor";
import {
	REPLAY_RESOURCE_ADAPTERS,
	REPLAY_RESOURCE_CAPABILITY_NAMES,
	REPLAY_RESOURCE_CONTRACT_VERSION,
	ReplayResourceObservationError,
	replayResourceObservationFailureReason,
	type ReplayResourceAttemptOutcome,
	type ReplayResourceCapabilityReport,
	type ReplayResourceCleanupError,
	type ReplayResourceFailure,
	type ReplayResourceFileObservation,
	type ReplayResourceFinalReport,
	type ReplayResourceIdentity,
	type ReplayResourceLedger,
	type ReplayResourceManifestChange,
	type ReplayResourceObservationResult,
	type ReplayResourceObserver,
	type ReplayResourceOwnedPathKind,
	type ReplayResourceOwnedPaths,
	type ReplayResourcePort,
	type ReplayResourceProcessObservation,
	type ReplayResourceProtectedRootChange,
	type ReplayResourceScopeSnapshot,
	type ReplayResourceShellCwdRootId,
	type ReplayResourceSocketObservation,
	type ReplayResourceViolation,
} from "./replayResourceContract";
import {
	ReplayManifestCaptureDiagnostics,
	captureReplayResourceManifest,
	compareReplayResourceManifests,
	type ReplayResourceManifest,
	ReplayWorkspaceToolDependencies,
	type ReplayWorkspaceToolDependencyInput,
} from "./replayResourceManifest";
import {
	captureReplayGitWorktreeSnapshot,
	compareReplayGitWorktreeSnapshots,
	type ReplayGitControlPolicy,
	type ReplayResourceGitWorktreeSnapshot,
} from "./replayResourceGitWorktree";
import {
	isReplayResourceRuntimeQuiescenceAttestationForScope,
	type ReplayResourceRuntimeQuiescenceAttestation,
} from "./replayResourceRuntimeBinding";

const MAX_VIOLATIONS = 32;
const MAX_PROCESS_OBSERVATIONS = 512;
const MAX_FILE_OBSERVATIONS = 512;
const MAX_SOCKET_OBSERVATIONS = 512;
const PORT_RELEASE_ATTEMPTS = 40;
const PORT_RELEASE_INTERVAL_MS = 25;
const PROCESS_RELEASE_ATTEMPTS = 40;
const PROCESS_RELEASE_INTERVAL_MS = 25;
const MAX_PORTS = 65;
const MAX_PROTECTED_ROOTS = 32;
const MAX_ROOT_PROCESSES = 128;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENVIRONMENT_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;
const OWNED_PATH_KINDS = ["workspace", "session", "home", "tmpdir"] as const;
const HOST_ENVIRONMENT_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "TZ", "TERM"] as const;
const OBSERVER_COMPONENT_BUDGET_MS = 15_000;
const PROCESS_COMPONENT_BUDGET_MS = 5_000;
const MANIFEST_COMPONENT_BUDGET_MS = 5_000;
const PORT_COMPONENT_BUDGET_MS = 2_000;
const OWNED_PATH_COMPONENT_BUDGET_MS = 2_000;

declare const replayResourceRuntimeStateBrand: unique symbol;
type ReplayResourceRuntimeState = Readonly<{
	[replayResourceRuntimeStateBrand]: never;
	status: "never_started" | "started";
}>;
const RUNTIME_NEVER_STARTED = Object.freeze({
	status: "never_started",
}) as ReplayResourceRuntimeState;
const RUNTIME_STARTED = Object.freeze({
	status: "started",
}) as ReplayResourceRuntimeState;
const scopeRuntimeStates = new WeakMap<object, ReplayResourceRuntimeState>();

type ProtectedRoot = Readonly<{ root_id: string; path: string }>;

type GitWorktreeGuard = Readonly<{
	repository_root: string;
	excluded_paths: readonly string[];
	artifact_root?: string;
	control: ReplayGitControlPolicy;
	baseline: ReplayResourceGitWorktreeSnapshot;
}>;

type ScopeProcess = {
	control: ProcessSupervisorObservedChild;
	observation: ReplayResourceProcessObservation;
};

export type ReplayResourceScopeCleanup = {
	remove_owned_path?(path: string): Promise<void> | void;
};

export type CreateReplayResourceScopeInput = {
	identity: ReplayResourceIdentity;
	owned_paths: ReplayResourceOwnedPaths;
	declared_ports?: readonly ReplayResourcePort[];
	granted_ports?: readonly ReplayResourcePort[];
	protected_roots?: readonly ProtectedRoot[];
	git_worktree?: Readonly<{
		repository_root: string;
		excluded_paths: readonly string[];
		generated_paths?: readonly string[];
		artifact_root?: string;
		control: ReplayGitControlPolicy;
	}>;
	observer?: ReplayResourceObserver;
	cleanup?: ReplayResourceScopeCleanup;
};

export async function createReplayResourceScope(
	input: CreateReplayResourceScopeInput,
): Promise<ReplayResourceScope> {
	return ReplayResourceScope.create(input);
}

export class ReplayResourceScope {
	readonly identity: ReplayResourceIdentity;
	readonly ownedPaths: ReplayResourceOwnedPaths;
	private declaredPorts: ReplayResourcePort[];
	private grantedPorts: ReplayResourcePort[];
	private readonly protectedRoots: readonly ProtectedRoot[];
	private readonly observedOwnedPaths: ReplayResourceOwnedPaths;
	private readonly observer?: ReplayResourceObserver;
	private readonly capabilityReportValue: ReplayResourceCapabilityReport;
	private readonly cleanup: ReplayResourceScopeCleanup;
	private readonly workspaceBaseline: ReplayResourceManifest;
	private readonly workspaceToolDependencies: ReplayWorkspaceToolDependencies;
	private readonly protectedBaselines: ReadonlyMap<string, ReplayResourceManifest>;
	private readonly gitWorktree: GitWorktreeGuard | undefined;
	private shellCwdRootIds: ReplayResourceShellCwdRootId[] = ["workspace"];
	private readonly processes = new Map<number, ScopeProcess>();
	private processObservations: ReplayResourceProcessObservation[] = [];
	private fileObservations: ReplayResourceFileObservation[] = [];
	private socketObservations: ReplayResourceSocketObservation[] = [];
	private workspaceChanges: ReplayResourceManifestChange[] = [];
	private protectedRootChanges: ReplayResourceProtectedRootChange[] = [];
	private verifiedProcessesEmpty = false;
	private verifiedOwnedPathsRemoved = false;
	private verifiedPorts: Array<{ host: string; port: number; released: boolean }> = [];
	private readonly violations: ReplayResourceViolation[] = [];
	private readonly violationKeys = new Set<string>();
	private violationsTruncated = false;
	private lifecycle: "active" | "finalizing" | "finalized" = "active";
	private finalization: Promise<ReplayResourceFinalReport> | null = null;

	private constructor(input: {
		identity: ReplayResourceIdentity;
		ownedPaths: ReplayResourceOwnedPaths;
		declaredPorts: readonly ReplayResourcePort[];
		grantedPorts: readonly ReplayResourcePort[];
		protectedRoots: readonly ProtectedRoot[];
		observedOwnedPaths: ReplayResourceOwnedPaths;
		observer?: ReplayResourceObserver;
		capabilityReport: ReplayResourceCapabilityReport;
		cleanup: ReplayResourceScopeCleanup;
		workspaceBaseline: ReplayResourceManifest;
		protectedBaselines: ReadonlyMap<string, ReplayResourceManifest>;
		gitWorktree?: GitWorktreeGuard;
	}) {
		this.identity = input.identity;
		this.ownedPaths = input.ownedPaths;
		this.declaredPorts = [...input.declaredPorts];
		this.grantedPorts = [...input.grantedPorts];
		this.protectedRoots = input.protectedRoots;
		this.observedOwnedPaths = input.observedOwnedPaths;
		this.observer = input.observer;
		this.capabilityReportValue = input.capabilityReport;
		this.cleanup = input.cleanup;
		this.workspaceBaseline = input.workspaceBaseline;
		this.workspaceToolDependencies = new ReplayWorkspaceToolDependencies(input.ownedPaths.workspace);
		this.protectedBaselines = input.protectedBaselines;
		this.gitWorktree = input.gitWorktree;
		scopeRuntimeStates.set(this, RUNTIME_NEVER_STARTED);
	}

	async registerWorkspaceToolDependencies(entries: readonly ReplayWorkspaceToolDependencyInput[]): Promise<void> {
		if (this.lifecycle !== "active" || scopeRuntimeStates.get(this) !== RUNTIME_NEVER_STARTED) throw new Error("Tool dependency registration must precede runtime start.");
		await this.workspaceToolDependencies.register(entries);
	}

	static async create(
		input: CreateReplayResourceScopeInput,
	): Promise<ReplayResourceScope> {
		const identity = snapshotIdentity(input.identity);
		const ownedPaths = snapshotOwnedPaths(input.owned_paths);
		const declaredPorts = snapshotPorts(input.declared_ports ?? []);
		const grantedPorts = snapshotPorts(input.granted_ports ?? []);
		const protectedRoots = snapshotProtectedRoots(input.protected_roots ?? []);
		const capabilityReport = input.observer
			? snapshotCapabilityReport(input.observer.capabilityReport())
			: unavailableCapabilityReport();
		validatePathSeparation(ownedPaths, protectedRoots);
		const normalizedOwnedPaths = await normalizeOwnedPaths(ownedPaths);
		const normalizedProtectedRoots = await normalizeProtectedRoots(
			protectedRoots,
		);
		validatePathSeparation(normalizedOwnedPaths, normalizedProtectedRoots);
		await assertOwnedPathsAreFresh(ownedPaths);
		const protectedBaselines = new Map<string, ReplayResourceManifest>();
		for (const root of protectedRoots) {
			protectedBaselines.set(
				root.root_id,
				await captureReplayResourceManifest(root.path),
			);
		}
		const gitWorktree = input.git_worktree
			? await snapshotGitWorktreeInput(input.git_worktree)
			: undefined;
		const createdPaths: string[] = [];
		try {
			for (const kind of OWNED_PATH_KINDS) {
				await mkdir(ownedPaths[kind]);
				createdPaths.push(ownedPaths[kind]);
			}
			const observedOwnedPaths = await realOwnedPaths(ownedPaths);
			const workspaceBaseline = await captureReplayResourceManifest(
				ownedPaths.workspace,
			);
			return new ReplayResourceScope({
				identity,
				ownedPaths,
				declaredPorts,
				grantedPorts,
				protectedRoots,
				observedOwnedPaths,
				observer: input.observer,
				capabilityReport,
				cleanup: input.cleanup ?? {},
				workspaceBaseline,
				protectedBaselines,
				gitWorktree,
			});
		} catch (error) {
			for (const path of createdPaths.reverse()) {
				await rm(path, { recursive: true, force: true }).catch(() => undefined);
			}
			throw error;
		}
	}

	buildToolEnvironment(
		hostEnvironment: Readonly<Record<string, string | undefined>> = process.env,
		managedEnvironment?: Readonly<Record<string, string>>,
	): Readonly<Record<string, string>> {
		const environment = Object.create(null) as Record<string, string>;
		for (const name of HOST_ENVIRONMENT_ALLOWLIST) {
			const value = hostEnvironment[name];
			if (typeof value === "string" && value.length > 0) {
				Object.defineProperty(environment, name, {
					value,
					enumerable: true,
					writable: false,
					configurable: false,
				});
			}
		}
		for (const [name, value] of [
			["HOME", this.ownedPaths.home],
			["TMPDIR", this.ownedPaths.tmpdir],
			["PWD", this.ownedPaths.workspace],
		] as const) {
			Object.defineProperty(environment, name, {
				value,
				enumerable: true,
				writable: false,
				configurable: false,
			});
		}
		if (managedEnvironment) {
			for (const [name, value] of Object.entries(managedEnvironment)) {
				if (name !== "NIMBLINGS_SCRATCH_DIR" && name !== "NIMBLINGS_RUN_DIR") {
					throw new Error(`Replay resource managed environment variable is not allowed: ${name}`);
				}
				if (
					typeof value !== "string" ||
					value.length === 0 ||
					value.includes("\0") ||
					!isAbsolute(value) ||
					value.split(/[\\/]/).includes("..")
				) {
					throw new Error(`Replay resource managed environment path is invalid: ${name}`);
				}
				let stat: ReturnType<typeof lstatSync>;
				try {
					stat = lstatSync(value);
				} catch {
					throw new Error(`Replay resource managed environment path does not exist: ${name}`);
				}
				if (stat.isSymbolicLink() || !stat.isDirectory()) {
					throw new Error(`Replay resource managed environment path must be a real directory: ${name}`);
				}
				const real = realpathSync(value);
				if (
					real === this.observedOwnedPaths.tmpdir ||
					!pathIsWithin(this.observedOwnedPaths.tmpdir, real)
				) {
					throw new Error(`Replay resource managed environment path is outside granted tmpdir: ${name}`);
				}
				Object.defineProperty(environment, name, {
					value: real,
					enumerable: true,
					writable: false,
					configurable: false,
				});
			}
		}
		for (const grant of this.grantedPorts) {
			if (!grant.environment_variable) continue;
			Object.defineProperty(environment, grant.environment_variable, {
				value: String(grant.port),
				enumerable: true,
				writable: false,
				configurable: false,
			});
		}
		return Object.freeze(environment);
	}

	declareAndGrantPort(port: ReplayResourcePort): void {
		if (this.lifecycle !== "active") {
			throw new Error("Replay resource port grants are closed.");
		}
		const declared = snapshotPorts([...this.declaredPorts, port]);
		const granted = snapshotPorts([...this.grantedPorts, port]);
		this.declaredPorts = [...declared];
		this.grantedPorts = [...granted];
	}

	createProcessSpawnObserver(
		hostEnvironment: Readonly<Record<string, string | undefined>> = process.env,
		shellCwdRootIds: readonly ReplayResourceShellCwdRootId[] = this.shellCwdRootIds,
	): ProcessSupervisorSpawnObserver {
		const allowedRootIds = snapshotShellCwdRootIds(shellCwdRootIds);
		return {
			prepareSpawn: (input) => {
				this.assertSpawnAllowed(input.cwd, allowedRootIds);
				const environment = this.buildToolEnvironment(hostEnvironment, input.managed_env);
				return {
					environment,
					spawned: (control) => {
						this.registerRootProcess(control, input.process_ref ?? null);
					},
					exited: (control) => {
						this.markRootExited(control.pid);
					},
				};
			},
		};
	}

	setShellCwdRootIds(
		rootIds: readonly ReplayResourceShellCwdRootId[],
	): void {
		if (this.lifecycle !== "active") {
			throw new Error("Replay resource shell cwd grants are closed.");
		}
		this.shellCwdRootIds = [...snapshotShellCwdRootIds(rootIds)];
	}

	/**
	 * Moves this scope out of the internally known "runtime never started"
	 * state. This transition is intentionally one-way: callers can make cleanup
	 * more conservative, but cannot manufacture deletion authority.
	 */
	markRuntimeStarted(): void {
		scopeRuntimeStates.set(this, RUNTIME_STARTED);
	}

	snapshot(): ReplayResourceScopeSnapshot {
		return deepFreeze({
			schema_version: REPLAY_RESOURCE_CONTRACT_VERSION,
			identity: this.identity,
			capability_report: this.capabilityReport(),
			ledger: this.ledgerSnapshot(),
			violations: this.violations.map((violation) => ({ ...violation })),
			violations_truncated: this.violationsTruncated,
		});
	}

	/** Fresh, non-destructive facts for an author checkpoint; historical observations are cumulative. */
	async checkpointResourceFacts() {
		await this.observeNow();
		return { live: [...this.processes.values()].filter(entry => entry.control.isTreeAlive()).map(entry => ({ ...entry.observation })),
			violations: this.snapshot().violations };
	}

	async observeNow(): Promise<ReplayResourceObservationResult> {
		if (!this.observer || this.processes.size === 0) {
			return this.observationResult();
		}
		try {
			const raw = await withObservationBudget(
				this.observer.snapshot(
					[...this.processes.values()].map((processRecord) => ({
						pid: processRecord.control.pid,
						process_group_id: processRecord.control.process_group_id,
					})),
				),
				OBSERVER_COMPONENT_BUDGET_MS,
			);
			this.mergeProcessObservations(raw.processes);
			this.mergeFileObservations(raw.files);
			this.mergeSocketObservations(raw.sockets);
			const grantedListenerEndpoints = raw.sockets.filter(
				(socket) =>
					socket.listening &&
					this.portIsGranted(socket.local_host, socket.local_port),
			);
			let terminateAttempt = false;
			for (const socket of raw.sockets) {
				if (
					socket.listening &&
					!this.portIsGranted(socket.local_host, socket.local_port)
				) {
					terminateAttempt = true;
					this.addViolation(
						`port:${socket.pid}:${socket.local_host}:${socket.local_port}`,
						{
							code: "port_not_granted",
							action: "attempt_terminated",
							observed: {
								host: socket.local_host,
								port: socket.local_port,
								pid: socket.pid,
							},
						},
					);
					continue;
				}
				if (
					!socket.listening &&
					socket.remote_host !== null &&
					socket.remote_port !== null &&
					!this.portIsGranted(socket.remote_host, socket.remote_port) &&
					!grantedListenerEndpoints.some(
						(listener) =>
							listener.local_host === socket.local_host &&
							listener.local_port === socket.local_port,
					)
				) {
					terminateAttempt = true;
					this.addViolation(
						`network:${socket.pid}:${socket.remote_host}:${socket.remote_port}`,
						{
							code: "network_not_granted",
							action: "attempt_terminated",
							observed: {
								host: socket.remote_host,
								port: socket.remote_port,
								pid: socket.pid,
							},
						},
					);
				}
			}
			for (const file of raw.files) {
				const location = this.fileLocation(file.path);
				if (
					file.type === "REG" &&
					location.scope === "external" &&
					location.pathHash &&
					isWritableFileAccess(file.access)
				) {
					terminateAttempt = true;
					this.addViolation(
						`external-write:${file.pid}:${file.fd}:${location.pathHash}`,
						{
							code: "external_writable_file",
							action: "attempt_terminated",
							observed: {
								path_hash: location.pathHash,
								pid: file.pid,
								access: file.access ?? "unknown",
							},
						},
					);
				}
			}
			if (terminateAttempt) {
				await this.terminateProcesses([]);
				await this.verifyPorts([]);
			}
		} catch (error) {
			const reason = replayResourceObservationFailureReason(error);
			this.addViolation("observer", {
				code: "resource_observation_failed",
				action: "attempt_failed",
				observed: {
					adapter: this.capabilityReport().adapter,
					...(reason ? { reason } : {}),
				},
			});
		}
		return this.observationResult();
	}

	finalize(
		outcome: ReplayResourceAttemptOutcome,
		runtimeAttestation?: ReplayResourceRuntimeQuiescenceAttestation,
	): Promise<ReplayResourceFinalReport> {
		if (!this.finalization) {
			this.lifecycle = "finalizing";
			let resolveFinalization!: (report: ReplayResourceFinalReport) => void;
			let rejectFinalization!: (error: unknown) => void;
			const finalization = new Promise<ReplayResourceFinalReport>(
				(resolve, reject) => {
					resolveFinalization = resolve;
					rejectFinalization = reject;
				},
			);
			this.finalization = finalization;
			const runtimeQuiesced = scopeRuntimeStates.get(this) ===
				RUNTIME_NEVER_STARTED ||
				isReplayResourceRuntimeQuiescenceAttestationForScope(
					runtimeAttestation,
					this,
				);
			void this.performFinalize(outcome, runtimeQuiesced).then(
				resolveFinalization,
				rejectFinalization,
			);
		}
		return this.finalization;
	}

	private async performFinalize(
		outcome: ReplayResourceAttemptOutcome,
		runtimeQuiesced: boolean,
	): Promise<ReplayResourceFinalReport> {
		const errors: ReplayResourceCleanupError[] = [];
		await this.observeNow();
		await boundedCleanupComponent(
			() => this.terminateProcesses(errors),
			PROCESS_COMPONENT_BUDGET_MS,
			errors,
			{ component: "process_scope", path_kind: null, code: "process_scope_release_failed" },
		);
  const diagnostics = new ReplayManifestCaptureDiagnostics(this.identity, this.processObservations);
  const stopBudgetObservation = diagnostics.watchBudget(MANIFEST_COMPONENT_BUDGET_MS);
  const beforeManifestErrors = errors.length;
  try {
			// withBudget never interrupted I/O: it awaited completion then rejected on elapsed time.
			// Keep the slow-scan diagnostic; actual capture failures are recorded by captureManifestChanges.
			await this.captureManifestChanges(errors, diagnostics);
  } finally {
   stopBudgetObservation();
   if (errors.length > beforeManifestErrors) diagnostics.report("component_failed");
  }
		await boundedCleanupComponent(
			() => this.verifyPorts(errors),
			PORT_COMPONENT_BUDGET_MS,
			errors,
			{ component: "port_verification", path_kind: null, code: "port_release_verification_failed" },
		);
		if (runtimeQuiesced) {
			await boundedCleanupComponent(
				() => this.removeOwnedPaths(errors),
				OWNED_PATH_COMPONENT_BUDGET_MS * OWNED_PATH_KINDS.length,
				errors,
				{ component: "owned_path", path_kind: null, code: "owned_path_remove_failed" },
			);
		} else {
			errors.push({
				component: "runtime",
				path_kind: null,
				code: "runtime_not_quiescent",
			});
		}
		this.lifecycle = "finalized";
		const snapshot = this.snapshot();
		const cleanupStatus = errors.length === 0
			? "completed"
			: "completed_with_failures";
		const status =
			outcome === "succeeded" &&
			this.violations.length === 0 &&
			errors.length === 0 &&
			this.verifiedProcessesEmpty &&
			this.verifiedOwnedPathsRemoved &&
			this.verifiedPorts.every((port) => port.released)
				? "completed"
				: "failed";
		return deepFreeze({
			...snapshot,
			status,
			outcome,
			automatic_llm_retry: false,
			cleanup: {
				status: cleanupStatus,
				errors: errors.map((error) => ({ ...error })),
			},
		});
	}

	private capabilityReport(): ReplayResourceCapabilityReport {
		return this.capabilityReportValue;
	}

	private ledgerSnapshot(): ReplayResourceLedger {
		return {
			declared: {
				owned_paths: this.ownedPaths,
				ports: this.declaredPorts.map((port) => ({ ...port })),
				protected_root_ids: [
					...this.protectedRoots.map((root) => root.root_id),
					...(this.gitWorktree ? ["git_worktree"] : []),
				],
				shell_cwd_root_ids: [...this.shellCwdRootIds],
			},
			granted: {
				owned_paths: this.ownedPaths,
				ports: this.grantedPorts.map((port) => ({ ...port })),
				shell_cwd_root_ids: [...this.shellCwdRootIds],
			},
			observed: {
				processes: this.processObservations.map((entry) => ({ ...entry })),
				files: this.fileObservations.map((entry) => ({ ...entry })),
				sockets: this.socketObservations.map((entry) => ({ ...entry })),
				workspace_changes: this.workspaceChanges.map((entry) => ({ ...entry })),
				workspace_tool_dependencies: this.workspaceToolDependencies.snapshot(),
				protected_root_changes: this.protectedRootChanges.map((entry) => ({
					...entry,
				})),
			},
			verified: {
				process_scope_empty: this.verifiedProcessesEmpty,
				owned_paths_removed: this.verifiedOwnedPathsRemoved,
				ports: this.verifiedPorts.map((entry) => ({ ...entry })),
			},
		};
	}

	private registerRootProcess(
		control: ProcessSupervisorObservedChild,
		processRef: string | null,
	): void {
		const observation: ReplayResourceProcessObservation = {
			pid: control.pid,
			parent_pid: process.pid,
			process_group_id: control.process_group_id,
			command: "supervised_child",
			role: "captain",
			process_ref: processRef,
			status: "running",
			evidence: "continuous",
		};
		this.processes.set(control.pid, { control, observation });
		this.upsertProcessObservation(observation);
	}

	private markRootExited(pid: number): void {
		const processRecord = this.processes.get(pid);
		if (!processRecord) return;
		processRecord.observation = {
			...processRecord.observation,
			status: "exited",
		};
		this.upsertProcessObservation(processRecord.observation);
	}

	private mergeProcessObservations(
		observations: readonly {
			pid: number;
			parent_pid: number | null;
			process_group_id: number | null;
			command: string;
		}[],
	): void {
		for (const observation of observations) {
			const exactRoot = this.processes.get(observation.pid);
			const owningRoot = exactRoot ?? this.owningRootForProcess(observation);
			this.upsertProcessObservation({
				pid: observation.pid,
				parent_pid: observation.parent_pid,
				process_group_id: observation.process_group_id,
				command: observation.command,
				role: exactRoot ? "captain" : "descendant",
				process_ref: owningRoot?.observation.process_ref ?? null,
				status: exactRoot?.observation.status ?? "running",
				evidence: exactRoot ? "continuous" : "snapshot",
			});
		}
	}

	private owningRootForProcess(observation: {
		process_group_id: number | null;
	}): ScopeProcess | undefined {
		if (observation.process_group_id === null) return undefined;
		return [...this.processes.values()].find(
			(processRecord) =>
				processRecord.control.process_group_id === observation.process_group_id,
		);
	}

	private mergeFileObservations(
		observations: readonly {
			pid: number;
			fd: string;
			access: string | null;
			type: string;
			path: string;
		}[],
	): void {
		const existing = new Set(
			this.fileObservations.map(
				(entry) => `${entry.pid}:${entry.fd}:${entry.scope}:${entry.path ?? entry.path_hash}`,
			),
		);
		for (const observation of observations) {
			const location = this.fileLocation(observation.path);
			const entry: ReplayResourceFileObservation = {
				pid: observation.pid,
				fd: observation.fd,
				access: observation.access,
				type: observation.type,
				scope: location.scope,
				path: location.path,
				path_hash: location.pathHash,
				evidence: "snapshot",
			};
			const key = `${entry.pid}:${entry.fd}:${entry.scope}:${entry.path ?? entry.path_hash}`;
			if (!existing.has(key) && this.fileObservations.length < MAX_FILE_OBSERVATIONS) {
				this.fileObservations.push(entry);
				existing.add(key);
			}
		}
	}

	private mergeSocketObservations(
		observations: readonly {
			pid: number;
			fd: string;
			family: string;
			local_host: string;
			local_port: number;
			remote_host: string | null;
			remote_port: number | null;
			state: string | null;
			listening: boolean;
		}[],
	): void {
		const existing = new Set(
			this.socketObservations.map(
				(entry) => `${entry.pid}:${entry.fd}:${entry.local_host}:${entry.local_port}:${entry.state}`,
			),
		);
		for (const observation of observations) {
			const entry: ReplayResourceSocketObservation = {
				...observation,
				evidence: "snapshot",
			};
			const key = `${entry.pid}:${entry.fd}:${entry.local_host}:${entry.local_port}:${entry.state}`;
			if (!existing.has(key) && this.socketObservations.length < MAX_SOCKET_OBSERVATIONS) {
				this.socketObservations.push(entry);
				existing.add(key);
			}
		}
	}

	private upsertProcessObservation(
		observation: ReplayResourceProcessObservation,
	): void {
		const index = this.processObservations.findIndex(
			(entry) => entry.pid === observation.pid,
		);
		if (index >= 0) {
			this.processObservations[index] = observation;
		} else if (this.processObservations.length < MAX_PROCESS_OBSERVATIONS) {
			this.processObservations.push(observation);
		}
	}

	private async terminateProcesses(
		errors: ReplayResourceCleanupError[],
	): Promise<void> {
		for (const processRecord of this.processes.values()) {
			try {
				await processRecord.control.stop();
				if (processRecord.observation.status !== "exited") {
					processRecord.observation = {
						...processRecord.observation,
						status: "stopped",
					};
				}
				this.upsertProcessObservation(processRecord.observation);
			} catch {
				errors.push({
					component: "process_scope",
					path_kind: null,
					code: "process_scope_release_failed",
				});
			}
		}
		for (let attempt = 0; attempt < PROCESS_RELEASE_ATTEMPTS; attempt += 1) {
			if ([...this.processes.values()].every((entry) => !entry.control.isTreeAlive())) {
				this.verifiedProcessesEmpty = true;
				this.processObservations = this.processObservations.map((observation) =>
					observation.status === "running"
						? { ...observation, status: "stopped" }
						: observation
				);
				break;
			}
			await delay(PROCESS_RELEASE_INTERVAL_MS);
		}
		if (!this.verifiedProcessesEmpty && errors.length === 0) {
			errors.push({
				component: "process_scope",
				path_kind: null,
				code: "process_scope_release_failed",
			});
		}
	}

	private async captureManifestChanges(
		errors: ReplayResourceCleanupError[],
  diagnostics: ReplayManifestCaptureDiagnostics,
	): Promise<void> {
		try {
			const workspaceAfter = await diagnostics.measure("workspace_manifest", this.ownedPaths.workspace,
				() => captureReplayResourceManifest(this.ownedPaths.workspace, diagnostics, this.workspaceToolDependencies));
			this.workspaceChanges = [
				...compareReplayResourceManifests(this.workspaceBaseline, new Map([...workspaceAfter].filter(([path]) => !this.workspaceToolDependencies.has(path)))),
				...this.workspaceToolDependencies.changes(),
			].sort((left, right) => left.path.localeCompare(right.path));
			for (const root of this.protectedRoots) {
				const before = this.protectedBaselines.get(root.root_id);
				if (!before) continue;
				const after = await diagnostics.measure("protected_manifest", root.path,
					() => captureReplayResourceManifest(root.path, diagnostics));
				const changes = compareReplayResourceManifests(before, after);
				for (const change of changes) {
					this.protectedRootChanges.push({
						root_id: root.root_id,
						...change,
					});
				}
				if (changes.length > 0) {
					this.addViolation(`protected:${root.root_id}`, {
						code: "protected_root_changed",
						action: "attempt_failed",
						observed: {
							root_id: root.root_id,
							change_count: changes.length,
						},
					});
				}
			}
			if (this.gitWorktree) {
    const gitWorktree = this.gitWorktree;
				const after = await diagnostics.measure("git_worktree", gitWorktree.repository_root, () => captureReplayGitWorktreeSnapshot({
					repository_root: gitWorktree.repository_root,
					excluded_paths: gitWorktree.excluded_paths,
					artifact_root: gitWorktree.artifact_root,
					control: gitWorktree.control,
     diagnostics,
				}));
				const changes = compareReplayGitWorktreeSnapshots(
					this.gitWorktree.baseline,
					after,
				);
				for (const change of changes) {
					this.protectedRootChanges.push({
						root_id: "git_worktree",
						...change,
					});
				}
				if (changes.length > 0) {
					this.addViolation("protected:git_worktree", {
						code: "protected_root_changed",
						action: "attempt_failed",
						observed: {
							root_id: "git_worktree",
							change_count: changes.length,
						},
					});
				}
			}
		} catch (error) {
   diagnostics.report("capture_threw", error);
			errors.push({
				component: "manifest",
				path_kind: null,
				code: "manifest_capture_failed",
			});
		}
	}

	private async verifyPorts(errors: ReplayResourceCleanupError[]): Promise<void> {
		const ports = uniquePorts([
			...this.grantedPorts,
			...this.socketObservations
				.filter((socket) => socket.listening)
				.map((socket) => ({
					host: socket.local_host,
					port: socket.local_port,
				})),
		]);
		this.verifiedPorts = [];
		const observer = this.observer;
		if (observer?.arePortsReleased && ports.length > 0) {
			let releasedByIndex = ports.map(() => false);
			for (let attempt = 0; attempt < PORT_RELEASE_ATTEMPTS; attempt += 1) {
				try {
					const observed = await withBudget(
						observer.arePortsReleased(ports),
						PORT_COMPONENT_BUDGET_MS,
					);
					if (
						!Array.isArray(observed) ||
						observed.length !== ports.length ||
						!observed.every((released) => typeof released === "boolean")
					) {
						throw new Error("Replay resource batch port result is invalid.");
					}
					releasedByIndex = [...observed];
				} catch {
					// A failed or malformed snapshot proves no release for this batch.
					releasedByIndex = ports.map(() => false);
				}
				if (releasedByIndex.every(Boolean)) break;
				await delay(PORT_RELEASE_INTERVAL_MS);
			}
			this.verifiedPorts = ports.map((port, index) => ({
				...port,
				released: releasedByIndex[index] === true,
			}));
			for (const port of this.verifiedPorts) {
				if (!port.released) {
					errors.push({
						component: "port_verification",
						path_kind: null,
						code: "port_release_verification_failed",
					});
				}
			}
			return;
		}
		for (const port of ports) {
			let released = false;
			if (observer) {
				for (let attempt = 0; attempt < PORT_RELEASE_ATTEMPTS; attempt += 1) {
					try {
						released = await withBudget(
							observer.isPortReleased(port.host, port.port),
							PORT_COMPONENT_BUDGET_MS,
						);
					} catch {
						released = false;
					}
					if (released) break;
					await delay(PORT_RELEASE_INTERVAL_MS);
				}
			}
			this.verifiedPorts.push({ ...port, released });
			if (!released) {
				errors.push({
					component: "port_verification",
					path_kind: null,
					code: "port_release_verification_failed",
				});
			}
		}
	}

	private async removeOwnedPaths(
		errors: ReplayResourceCleanupError[],
	): Promise<void> {
		for (const kind of OWNED_PATH_KINDS) {
			let removalFailed = false;
			try {
				if (this.cleanup.remove_owned_path) {
					await withBudget(
						Promise.resolve(this.cleanup.remove_owned_path(this.ownedPaths[kind])),
						OWNED_PATH_COMPONENT_BUDGET_MS,
					);
				} else {
					await withBudget(
						rm(this.ownedPaths[kind], { recursive: true, force: true }),
						OWNED_PATH_COMPONENT_BUDGET_MS,
					);
				}
			} catch {
				removalFailed = true;
				errors.push({
					component: "owned_path",
					path_kind: kind,
					code: "owned_path_remove_failed",
				});
			}
			if (!removalFailed && existsSync(this.ownedPaths[kind])) {
				errors.push({
					component: "owned_path",
					path_kind: kind,
					code: "owned_path_remove_failed",
				});
			}
		}
		this.verifiedOwnedPathsRemoved = OWNED_PATH_KINDS.every(
			(kind) => !existsSync(this.ownedPaths[kind]),
		);
	}

	private fileLocation(path: string): {
		scope: ReplayResourceOwnedPathKind | "external";
		path: string | null;
		pathHash: string | null;
	} {
		for (const kind of OWNED_PATH_KINDS) {
			const relativePath = relative(this.observedOwnedPaths[kind], path);
			if (
				relativePath === "" ||
				(!relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath))
			) {
				return {
					scope: kind,
					path: relativePath.split(sep).join("/") || ".",
					pathHash: null,
				};
			}
		}
		return {
			scope: "external",
			path: null,
			pathHash: createHash("sha256").update(path).digest("hex"),
		};
	}

	private portIsGranted(host: string, port: number): boolean {
		return this.grantedPorts.some(
			(grant) => grant.host === host && grant.port === port,
		);
	}

	private addViolation(
		key: string,
		input: Pick<ReplayResourceViolation, "code" | "action" | "observed">,
	): void {
		if (this.violationKeys.has(key)) return;
		this.violationKeys.add(key);
		if (this.violations.length >= MAX_VIOLATIONS) {
			this.violationsTruncated = true;
			return;
		}
		this.violations.push({
			sequence: this.violations.length + 1,
			...input,
			cleanup: "required",
			automatic_llm_retry: false,
			granted: this.grantedPorts.map((port) => ({ ...port })),
		});
	}

	private observationResult(): ReplayResourceObservationResult {
		if (this.violations.length === 0) {
			return deepFreeze({ status: "clean", failure: null });
		}
		const failure: ReplayResourceFailure = {
			code: "replay_resource_violation",
			automatic_llm_retry: false,
			violations: this.violations.map((violation) => ({ ...violation })),
		};
		return deepFreeze({ status: "violation", failure });
	}

	private assertSpawnAllowed(
		cwd: string | undefined,
		allowedRootIds: readonly ReplayResourceShellCwdRootId[],
	): void {
		if (this.lifecycle !== "active") {
			throw new Error("Replay resource scope is not active.");
		}
		if (cwd !== undefined) {
			const candidate = normalizeCandidateSync(resolve(cwd));
			const allowed = allowedRootIds.some((rootId) =>
				pathIsWithin(this.observedOwnedPaths[rootId], candidate),
			);
			if (!allowed) {
				throw new Error("Replay resource shell cwd is outside granted roots.");
			}
		}
		if (this.processes.size >= MAX_ROOT_PROCESSES) {
			throw new Error("Replay resource process limit exceeded.");
		}
	}
}

function snapshotIdentity(value: ReplayResourceIdentity): ReplayResourceIdentity {
	if (!ID_PATTERN.test(value.run_id) || !ID_PATTERN.test(value.attempt_id)) {
		throw new Error("Replay resource identity is invalid.");
	}
	return Object.freeze({ run_id: value.run_id, attempt_id: value.attempt_id });
}

function snapshotOwnedPaths(value: ReplayResourceOwnedPaths): ReplayResourceOwnedPaths {
	const result = {} as Record<ReplayResourceOwnedPathKind, string>;
	const seen = new Set<string>();
	for (const kind of OWNED_PATH_KINDS) {
		const path = value[kind];
		if (!isExactAbsolutePath(path) || path === resolve("/")) {
			throw new Error("Replay resource owned path is invalid.");
		}
		if (seen.has(path)) {
			throw new Error("Replay resource owned paths must be distinct.");
		}
		seen.add(path);
		result[kind] = path;
	}
	return Object.freeze(result as ReplayResourceOwnedPaths);
}

function snapshotPorts(values: readonly ReplayResourcePort[]): readonly ReplayResourcePort[] {
	if (values.length > MAX_PORTS) {
		throw new Error("Replay resource port limit exceeded.");
	}
	const environmentVariables = new Set<string>();
	const ports = values.map((value) => {
		if (
			typeof value.host !== "string" ||
			value.host.length === 0 ||
			value.host.length > 255 ||
			!Number.isInteger(value.port) ||
			value.port < 1 ||
			value.port > 65_535 ||
			(value.environment_variable !== undefined &&
				!ENVIRONMENT_NAME_PATTERN.test(value.environment_variable))
		) {
			throw new Error("Replay resource port is invalid.");
		}
		if (
			value.environment_variable !== undefined &&
			environmentVariables.has(value.environment_variable)
		) {
			throw new Error("Replay resource port environment variable is duplicated.");
		}
		if (value.environment_variable !== undefined) {
			environmentVariables.add(value.environment_variable);
		}
		return Object.freeze({
			host: value.host,
			port: value.port,
			...(value.environment_variable
				? { environment_variable: value.environment_variable }
				: {}),
		});
	});
	return Object.freeze(ports);
}

function snapshotProtectedRoots(values: readonly ProtectedRoot[]): readonly ProtectedRoot[] {
	if (values.length > MAX_PROTECTED_ROOTS) {
		throw new Error("Replay resource protected root limit exceeded.");
	}
	const seen = new Set<string>();
	return Object.freeze(
		values.map((value) => {
			if (
				!ID_PATTERN.test(value.root_id) ||
				!isExactAbsolutePath(value.path) ||
				seen.has(value.root_id)
			) {
				throw new Error("Replay resource protected root is invalid.");
			}
			seen.add(value.root_id);
			return Object.freeze({ root_id: value.root_id, path: value.path });
		}),
	);
}

function validatePathSeparation(
	ownedPaths: ReplayResourceOwnedPaths,
	protectedRoots: readonly ProtectedRoot[],
): void {
	const ownedValues = Object.values(ownedPaths);
	for (let leftIndex = 0; leftIndex < ownedValues.length; leftIndex += 1) {
		for (
			let rightIndex = leftIndex + 1;
			rightIndex < ownedValues.length;
			rightIndex += 1
		) {
			if (pathsOverlap(ownedValues[leftIndex]!, ownedValues[rightIndex]!)) {
				throw new Error("Replay resource owned paths must not overlap.");
			}
		}
	}
	for (const owned of ownedValues) {
		for (const protectedRoot of protectedRoots) {
			if (pathsOverlap(owned, protectedRoot.path)) {
				throw new Error("Replay resource owned and protected paths overlap.");
			}
		}
	}
}

async function normalizeOwnedPaths(
	ownedPaths: ReplayResourceOwnedPaths,
): Promise<ReplayResourceOwnedPaths> {
	const result = {} as Record<ReplayResourceOwnedPathKind, string>;
	for (const kind of OWNED_PATH_KINDS) {
		result[kind] = await resolveThroughExistingAncestor(ownedPaths[kind]);
	}
	return Object.freeze(result as ReplayResourceOwnedPaths);
}

async function normalizeProtectedRoots(
	protectedRoots: readonly ProtectedRoot[],
): Promise<readonly ProtectedRoot[]> {
	return Object.freeze(
		await Promise.all(
			protectedRoots.map(async (root) =>
				Object.freeze({
					root_id: root.root_id,
					path: await resolveThroughExistingAncestor(root.path),
				}),
			),
		),
	);
}

async function assertOwnedPathsAreFresh(
	ownedPaths: ReplayResourceOwnedPaths,
): Promise<void> {
	for (const kind of OWNED_PATH_KINDS) {
		try {
			await lstat(ownedPaths[kind]);
			throw new Error("Replay resource owned path already exists.");
		} catch (error) {
			const code = errorCode(error);
			if (code !== "ENOENT") throw error;
		}
		let parentMetadata: Awaited<ReturnType<typeof lstat>>;
		try {
			parentMetadata = await lstat(dirname(ownedPaths[kind]));
		} catch {
			throw new Error("Replay resource owned path parent is invalid.");
		}
		if (!parentMetadata.isDirectory()) {
			throw new Error("Replay resource owned path parent is invalid.");
		}
	}
}

async function realOwnedPaths(
	ownedPaths: ReplayResourceOwnedPaths,
): Promise<ReplayResourceOwnedPaths> {
	const result = {} as Record<ReplayResourceOwnedPathKind, string>;
	for (const kind of OWNED_PATH_KINDS) {
		result[kind] = await realpath(ownedPaths[kind]);
	}
	return Object.freeze(result as ReplayResourceOwnedPaths);
}

async function resolveThroughExistingAncestor(candidate: string): Promise<string> {
	let current = candidate;
	const missingSegments: string[] = [];
	while (true) {
		try {
			await lstat(current);
			const existingRealPath = await realpath(current);
			return resolve(existingRealPath, ...missingSegments.reverse());
		} catch (error) {
			if (errorCode(error) !== "ENOENT") {
				throw new Error("Replay resource path could not be resolved.");
			}
			const parent = dirname(current);
			if (parent === current) {
				throw new Error("Replay resource path could not be resolved.");
			}
			missingSegments.push(basename(current));
			current = parent;
		}
	}
}

async function snapshotGitWorktreeInput(input: Readonly<{
	repository_root: string;
	excluded_paths: readonly string[];
	generated_paths?: readonly string[];
	artifact_root?: string;
	control: ReplayGitControlPolicy;
}>): Promise<GitWorktreeGuard> {
	if (!isExactAbsolutePath(input.repository_root)) {
		throw new Error("Replay Git worktree root is invalid.");
	}
	const repositoryRoot = await realpath(input.repository_root);
	const excludedPaths = input.excluded_paths.map((path) => {
		if (!isExactAbsolutePath(path)) {
			throw new Error("Replay Git worktree exclusion is invalid.");
		}
		return path;
	});
	const baseline = await captureReplayGitWorktreeSnapshot({
		repository_root: repositoryRoot,
		excluded_paths: excludedPaths,
		generated_paths: input.generated_paths,
		artifact_root: input.artifact_root,
		control: input.control,
	});
	return Object.freeze({
		repository_root: repositoryRoot,
		excluded_paths: Object.freeze([...excludedPaths]),
		artifact_root: input.artifact_root,
		control: Object.freeze({
			owner: input.control.owner,
			timeout_ms: input.control.timeout_ms,
		}),
		baseline,
	});
}

function snapshotShellCwdRootIds(
	values: readonly ReplayResourceShellCwdRootId[],
): readonly ReplayResourceShellCwdRootId[] {
	if (values.length < 1 || values.length > 2) {
		throw new Error("Replay resource shell cwd root grant is invalid.");
	}
	const result: ReplayResourceShellCwdRootId[] = [];
	for (const value of values) {
		if (
			(value !== "workspace" && value !== "session") ||
			result.includes(value)
		) {
			throw new Error("Replay resource shell cwd root grant is invalid.");
		}
		result.push(value);
	}
	if (!result.includes("workspace")) {
		throw new Error("Replay resource workspace shell cwd root is required.");
	}
	return Object.freeze(result);
}

function isWritableFileAccess(access: string | null): boolean {
	return access === "w" || access === "u" || access === "rw";
}

function normalizeCandidateSync(candidate: string): string {
	let ancestor = candidate;
	const tail: string[] = [];
	while (!existsSync(ancestor)) {
		const parent = dirname(ancestor);
		if (parent === ancestor) {
			throw new Error("Replay resource shell cwd has no existing ancestor.");
		}
		tail.unshift(basename(ancestor));
		ancestor = parent;
	}
	return resolve(realpathSync(ancestor), ...tail);
}

function pathIsWithin(root: string, candidate: string): boolean {
	return isWithin(root, candidate);
}

function snapshotCapabilityReport(
	value: ReplayResourceCapabilityReport,
): ReplayResourceCapabilityReport {
	if (
		value.schema_version !== REPLAY_RESOURCE_CONTRACT_VERSION ||
		!REPLAY_RESOURCE_ADAPTERS.includes(value.adapter)
	) {
		throw new Error("Replay resource capability report is invalid.");
	}
	const capabilities = Object.create(null) as Record<
		(typeof REPLAY_RESOURCE_CAPABILITY_NAMES)[number],
		"enforce" | "continuous" | "snapshot" | "unsupported"
	>;
	for (const name of REPLAY_RESOURCE_CAPABILITY_NAMES) {
		const level = value.capabilities[name];
		if (
			level !== "enforce" &&
			level !== "continuous" &&
			level !== "snapshot" &&
			level !== "unsupported"
		) {
			throw new Error("Replay resource capability report is invalid.");
		}
		capabilities[name] = level;
	}
	return deepFreeze({
		schema_version: REPLAY_RESOURCE_CONTRACT_VERSION,
		adapter: value.adapter,
		capabilities,
	});
}

function unavailableCapabilityReport(): ReplayResourceCapabilityReport {
	const capabilities = Object.create(null) as Record<
		(typeof REPLAY_RESOURCE_CAPABILITY_NAMES)[number],
		"unsupported"
	>;
	for (const name of REPLAY_RESOURCE_CAPABILITY_NAMES) {
		capabilities[name] = "unsupported";
	}
	return deepFreeze({
		schema_version: REPLAY_RESOURCE_CONTRACT_VERSION,
		adapter: "unavailable",
		capabilities,
	});
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? (error as { code?: string }).code
		: undefined;
}

function pathsOverlap(left: string, right: string): boolean {
	return isWithin(left, right) || isWithin(right, left);
}

function isWithin(root: string, candidate: string): boolean {
	const value = relative(root, candidate);
	return (
		value === "" ||
		(!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value))
	);
}

function isExactAbsolutePath(value: string): boolean {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		!value.includes("\0") &&
		isAbsolute(value) &&
		resolve(value) === value
	);
}

function uniquePorts(values: readonly { host: string; port: number }[]): Array<{
	host: string;
	port: number;
}> {
	const seen = new Set<string>();
	const result: Array<{ host: string; port: number }> = [];
	for (const value of values) {
		const key = `${value.host}:${value.port}`;
		if (seen.has(key)) continue;
		seen.add(key);
		result.push({ host: value.host, port: value.port });
	}
	return result;
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function boundedCleanupComponent(
	run: () => Promise<unknown>,
	milliseconds: number,
	errors: ReplayResourceCleanupError[],
	failure: ReplayResourceCleanupError,
): Promise<void> {
	try {
		await withBudget(Promise.resolve().then(run), milliseconds);
	} catch {
		if (!errors.some((error) =>
			error.component === failure.component &&
			error.path_kind === failure.path_kind &&
			error.code === failure.code
		)) errors.push(failure);
	}
}

async function withBudget<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
	let exceeded = false;
	const timer = setTimeout(() => {
		exceeded = true;
	}, milliseconds);
	try {
		const value = await promise;
		if (exceeded) {
			throw new Error("Replay resource component exceeded its budget.");
		}
		return value;
	} finally {
		clearTimeout(timer);
	}
}

function withObservationBudget<T>(
	promise: Promise<T>,
	milliseconds: number,
): Promise<T> {
	return new Promise<T>((resolveBudget, rejectBudget) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			rejectBudget(
				new ReplayResourceObservationError("snapshot_budget_exceeded"),
			);
		}, milliseconds);
		void promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolveBudget(value);
			},
			(error: unknown) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				rejectBudget(error);
			},
		);
	});
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
	if (!value || typeof value !== "object" || seen.has(value as object)) return value;
	seen.add(value as object);
	for (const key of Reflect.ownKeys(value as object)) {
		const descriptor = Object.getOwnPropertyDescriptor(value as object, key);
		if (descriptor && "value" in descriptor) deepFreeze(descriptor.value, seen);
	}
	return Object.freeze(value);
}
