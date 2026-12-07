export const REPLAY_RESOURCE_CONTRACT_VERSION = 1 as const;

export const SANDBOX_RESOURCE_CONTRACT_VERSION = 1 as const;

export const SANDBOX_CAPABILITY_NAMES = Object.freeze([
	"mount_boundary",
	"pid_namespace",
	"user_namespace",
	"network_namespace",
	"cgroup_resource_controls",
	"provider_isolation",
	"race_safe_file_operations",
	"cleanup_verification",
] as const);

export type SandboxCapabilityName =
	(typeof SANDBOX_CAPABILITY_NAMES)[number];
export type SandboxRunMode = "replay" | "record";

/**
 * Production replay resource supervision is deliberately versioned separately
 * from the historical all-or-nothing Linux coordinator contract. The legacy
 * fields stay explicit and unsupported; acceptance is based only on
 * the truthful resource capability profile.
 */
export type SandboxReplayResourceCapabilityRecord = Readonly<{
	schema_version: 1;
	backend_id: string;
	backend_kind: "darwin_replay_resource" | "linux_replay_resource" | "unavailable";
	backend_version: "1";
	supported_targets: readonly Readonly<{
		host: string;
		architecture: string;
	}>[];
	resource_capabilities: ReplayResourceCapabilityReport;
	legacy_linux_capabilities: Readonly<
		Record<SandboxCapabilityName, "unsupported">
	>;
}>;

export type SandboxReplayResourcePreflight = Readonly<{
	schema_version: 1;
	status: "supported" | "unsupported";
	capability_record: SandboxReplayResourceCapabilityRecord;
}>;

export function unsupportedCapabilityStatuses(): Record<
	SandboxCapabilityName,
	"unsupported"
> {
	return {
		mount_boundary: "unsupported",
		pid_namespace: "unsupported",
		user_namespace: "unsupported",
		network_namespace: "unsupported",
		cgroup_resource_controls: "unsupported",
		provider_isolation: "unsupported",
		race_safe_file_operations: "unsupported",
		cleanup_verification: "unsupported",
	};
}

export const REPLAY_RESOURCE_CAPABILITY_LEVELS = [
	"enforce",
	"continuous",
	"snapshot",
	"unsupported",
] as const;

export type ReplayResourceCapabilityLevel =
	(typeof REPLAY_RESOURCE_CAPABILITY_LEVELS)[number];

export const REPLAY_RESOURCE_CAPABILITY_NAMES = [
	"structured_file_mutation_boundary",
	"process_spawn_registration",
	"process_descendants",
	"open_files",
	"sockets",
	"port_release_verification",
	"workspace_manifest",
	"protected_root_manifest",
	"syscall_history",
	"network_pre_packet_denial",
	"hostile_code_confinement",
] as const;

export type ReplayResourceCapabilityName =
	(typeof REPLAY_RESOURCE_CAPABILITY_NAMES)[number];

export const REPLAY_RESOURCE_ADAPTERS = [
	"darwin_lsof_snapshot",
	"linux_lsof_snapshot",
	"unavailable",
] as const;

export type ReplayResourceCapabilityReport = Readonly<{
	schema_version: 1;
	adapter: (typeof REPLAY_RESOURCE_ADAPTERS)[number];
	capabilities: Readonly<
		Record<ReplayResourceCapabilityName, ReplayResourceCapabilityLevel>
	>;
}>;

export type ReplayResourceIdentity = Readonly<{
	run_id: string;
	attempt_id: string;
}>;

export type ReplayResourceOwnedPaths = Readonly<{
	workspace: string;
	session: string;
	home: string;
	tmpdir: string;
}>;

export type ReplayResourceOwnedPathKind = keyof ReplayResourceOwnedPaths;

export type ReplayResourceShellCwdRootId = "workspace" | "session";

export type ReplayResourcePort = Readonly<{
	host: string;
	port: number;
	environment_variable?: string;
}>;

export type ReplayResourceProcessObservation = Readonly<{
	pid: number;
	parent_pid: number | null;
	process_group_id: number | null;
	command: string;
	role: "captain" | "descendant";
	process_ref: string | null;
	status: "running" | "exited" | "stopped";
	evidence: "continuous" | "snapshot";
}>;

export type ReplayResourceFileObservation = Readonly<{
	pid: number;
	fd: string;
	access: string | null;
	type: string;
	scope: ReplayResourceOwnedPathKind | "external";
	path: string | null;
	path_hash: string | null;
	evidence: "snapshot";
}>;

export type ReplayResourceSocketObservation = Readonly<{
	pid: number;
	fd: string;
	family: string;
	local_host: string;
	local_port: number;
	remote_host: string | null;
	remote_port: number | null;
	state: string | null;
	listening: boolean;
	evidence: "snapshot";
}>;

export type ReplayResourceManifestChange = Readonly<{
	path: string;
	change: "created" | "modified" | "deleted";
}>;

/** Provisioned by the harness, never inferred from a directory name. */
export type ReplayWorkspaceToolDependency = Readonly<{
	path: string;
	producer: "project_playwright";
	source_package: "project_playwright" | "@playwright/test" | "playwright" | "playwright-core";
	source_version: string;
	reason: "tool_provisioned_dependency";
	fingerprint: Readonly<{
		kind: "directory" | "file";
		dev: string;
		ino: string;
		mode: string;
		size: string;
		mtime_ns: string;
		ctime_ns: string;
	}>;
	status: "unchanged" | "modified" | "deleted";
	content_hash_excluded: boolean;
}>;

export type ReplayResourceProtectedRootChange =
	ReplayResourceManifestChange & Readonly<{ root_id: string }>;

export type ReplayResourceViolationCode =
	| "port_not_granted"
	| "network_not_granted"
	| "external_writable_file"
	| "protected_root_changed"
	| "resource_observation_failed";

export const REPLAY_RESOURCE_OBSERVATION_FAILURE_REASONS = [
	"command_timeout",
	"command_max_buffer",
	"command_exit_status",
	"command_spawn_error",
	"snapshot_budget_exceeded",
	"unknown",
] as const;

export type ReplayResourceObservationFailureReason =
	(typeof REPLAY_RESOURCE_OBSERVATION_FAILURE_REASONS)[number];

export class ReplayResourceObservationError extends Error {
	readonly reason: ReplayResourceObservationFailureReason;

	constructor(reason: ReplayResourceObservationFailureReason) {
		super("Replay resource observation failed.");
		this.name = "ReplayResourceObservationError";
		this.reason = reason;
	}
}

export function replayResourceObservationFailureReason(
	error: unknown,
): ReplayResourceObservationFailureReason | undefined {
	return error instanceof ReplayResourceObservationError
		? error.reason
		: undefined;
}

export type ReplayResourceViolation = Readonly<{
	sequence: number;
	code: ReplayResourceViolationCode;
	action: "attempt_terminated" | "attempt_failed";
	cleanup: "required";
	automatic_llm_retry: false;
	observed:
		| Readonly<{ host: string; port: number; pid: number }>
		| Readonly<{ path_hash: string; pid: number; access: string }>
		| Readonly<{ root_id: string; change_count: number }>
		| Readonly<{
			adapter: string;
			reason?: ReplayResourceObservationFailureReason;
		}>;
	granted: readonly ReplayResourcePort[];
}>;

export type ReplayResourceLedger = Readonly<{
	declared: Readonly<{
		owned_paths: ReplayResourceOwnedPaths;
		ports: readonly ReplayResourcePort[];
		protected_root_ids: readonly string[];
		shell_cwd_root_ids: readonly ReplayResourceShellCwdRootId[];
	}>;
	granted: Readonly<{
		owned_paths: ReplayResourceOwnedPaths;
		ports: readonly ReplayResourcePort[];
		shell_cwd_root_ids: readonly ReplayResourceShellCwdRootId[];
	}>;
	observed: Readonly<{
		processes: readonly ReplayResourceProcessObservation[];
		files: readonly ReplayResourceFileObservation[];
		sockets: readonly ReplayResourceSocketObservation[];
		workspace_changes: readonly ReplayResourceManifestChange[];
		/** Optional when reading legacy reports; new scopes always emit the inventory. */
		workspace_tool_dependencies?: readonly ReplayWorkspaceToolDependency[];
		protected_root_changes: readonly ReplayResourceProtectedRootChange[];
	}>;
	verified: Readonly<{
		process_scope_empty: boolean;
		owned_paths_removed: boolean;
		ports: readonly Readonly<{
			host: string;
			port: number;
			released: boolean;
		}>[];
	}>;
}>;

export type ReplayResourceScopeSnapshot = Readonly<{
	schema_version: 1;
	identity: ReplayResourceIdentity;
	capability_report: ReplayResourceCapabilityReport;
	ledger: ReplayResourceLedger;
	violations: readonly ReplayResourceViolation[];
	violations_truncated: boolean;
}>;

export type ReplayResourceAttemptOutcome =
	| "succeeded"
	| "failed"
	| "timed_out"
	| "cancelled";

export type ReplayResourceCleanupError = Readonly<{
	component:
		| "owned_path"
		| "process_scope"
		| "port_verification"
		| "manifest"
		| "runtime";
	path_kind: ReplayResourceOwnedPathKind | null;
	code:
		| "owned_path_remove_failed"
		| "process_scope_release_failed"
		| "port_release_verification_failed"
		| "manifest_capture_failed"
		| "runtime_not_quiescent";
}>;

export type ReplayResourceFinalReport = ReplayResourceScopeSnapshot &
	Readonly<{
		status: "completed" | "failed";
		outcome: ReplayResourceAttemptOutcome;
		automatic_llm_retry: false;
		cleanup: Readonly<{
			status: "completed" | "completed_with_failures";
			errors: readonly ReplayResourceCleanupError[];
		}>;
	}>;

export type ReplayResourceFailure = Readonly<{
	code: "replay_resource_violation";
	automatic_llm_retry: false;
	violations: readonly ReplayResourceViolation[];
}>;

export type ReplayResourceObservationResult = Readonly<{
	status: "clean" | "violation";
	failure: ReplayResourceFailure | null;
}>;

export type ReplayResourceRawProcess = Readonly<{
	pid: number;
	parent_pid: number | null;
	process_group_id: number | null;
	command: string;
}>;

export type ReplayResourceProcessRoot = Readonly<{
	pid: number;
	process_group_id: number | null;
}>;

export type ReplayResourceRawFile = Readonly<{
	pid: number;
	fd: string;
	access: string | null;
	type: string;
	path: string;
}>;

export type ReplayResourceRawSocket = Readonly<{
	pid: number;
	fd: string;
	family: string;
	local_host: string;
	local_port: number;
	remote_host: string | null;
	remote_port: number | null;
	state: string | null;
	listening: boolean;
}>;

export type ReplayResourceRawSnapshot = Readonly<{
	processes: readonly ReplayResourceRawProcess[];
	files: readonly ReplayResourceRawFile[];
	sockets: readonly ReplayResourceRawSocket[];
}>;

export interface ReplayResourceObserver {
	capabilityReport(): ReplayResourceCapabilityReport;
	snapshot(roots: readonly ReplayResourceProcessRoot[]): Promise<ReplayResourceRawSnapshot>;
	isPortReleased(host: string, port: number): Promise<boolean>;
	arePortsReleased?(
		ports: readonly Readonly<{ host: string; port: number }>[],
	): Promise<readonly boolean[]>;
}
