import { type ProcessSupervisorObservedChild, type ProcessSupervisorSpawnObserver, ShellProcessSupervisor } from "../../../../tools/shell/processSupervisor";
import type {
	ShellCancellationSignal,
	ShellExecInput,
	ShellSupervisorResult,
} from "../../../../tools/shell/types";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ReplayFileMutationBoundary } from "../../../../tools/builtins/filesystemToolSupport";
import type {
	ReplayResourceIdentity,
	ReplayResourceOwnedPaths,
	ReplayResourcePort,
	ReplayResourceShellCwdRootId,
	SandboxRunMode,
} from "./replayResourceContract";
import { createReplayFileMutationBoundary } from "./replayResourceFileBoundary";
import type { ReplayResourceScope } from "./replayResourceScope";

declare const replayResourceExecutionCapabilityBrand: unique symbol;

export type ReplayResourceExecutionCapability = Readonly<{
	[replayResourceExecutionCapabilityBrand]: never;
}>;

export type ReplayResourceRuntimeBinding = Readonly<{
	identity: ReplayResourceIdentity;
	owned_paths: ReplayResourceOwnedPaths;
	listener: Readonly<{ host: string; port: number }>;
	tool_environment: Readonly<Record<string, string>>;
	cancellation_signal: AbortSignal;
	shell_cwd_root_ids: readonly ReplayResourceShellCwdRootId[];
	shell_supervisor: ShellProcessSupervisor;
	/** Independent Session ownership, with the same scope's spawn registration and cwd boundary. */
	create_session_shell_supervisor(): ShellProcessSupervisor;
	file_mutation_boundary: ReplayFileMutationBoundary;
	stop_observation(): Promise<void>;
}>;

declare const replayResourceRuntimeQuiescenceAttestationBrand: unique symbol;

export type ReplayResourceRuntimeQuiescenceAttestation = Readonly<{
	[replayResourceRuntimeQuiescenceAttestationBrand]: never;
}>;

export type ReplayResourceExecutionClaim = Readonly<{
	run_id: string;
	attempt_id: string;
	mode: SandboxRunMode;
	scenario_id: string;
	binding: ReplayResourceRuntimeBinding;
}>;

type AuthorityState = {
	claim: ReplayResourceExecutionClaim;
	status: "issued" | "claimed" | "invalidated";
};

const authorityStates = new WeakMap<object, AuthorityState>();
const runtimeBindings = new WeakSet<object>();
const remoteSignalControls = new WeakMap<object, Map<string, ProcessSupervisorObservedChild>>();
const ownedSignalers = new WeakMap<object, (processRef: string, signal: NodeJS.Signals) => void>();
/** External event: signal only the still-owned live child selected by its native process_ref. */
export async function signalReplayOwnedProcess(binding: ReplayResourceRuntimeBinding, processRef: string, signal: NodeJS.Signals): Promise<void> {
	const remote = remoteSignalControls.get(binding)?.get(processRef);
	if (remote) {
		if (!remote.isTreeAlive()) throw new Error("Source Shell process is no longer owned and live.");
		process.kill(remote.process_group_id ? -remote.process_group_id : remote.pid, signal); return;
	}
	const send = ownedSignalers.get(binding);
	if (!send) throw new Error("Replay process signal requires an issued runtime binding.");
	send(processRef, signal);
}
const quiescentRuntimeBindings = new WeakSet<object>();
const runtimeBindingScopes = new WeakMap<object, ReplayResourceScope>();
const runtimeQuiescenceAttestations = new WeakMap<
	object,
	Readonly<{ binding: ReplayResourceRuntimeBinding; scope: ReplayResourceScope }>
>();

export async function createReplayResourceRuntimeBinding(input: {
	scope: ReplayResourceScope;
	listener: Pick<ReplayResourcePort, "host" | "port">;
	observation_interval_ms?: number;
	host_environment?: Readonly<Record<string, string | undefined>>;
	abort_signal?: AbortSignal;
	shell_cwd_root_ids?: readonly ReplayResourceShellCwdRootId[];
}): Promise<ReplayResourceRuntimeBinding> {
	const listener = snapshotListener(input.listener);
	const granted = input.scope.snapshot().ledger.granted.ports.some(
		(port) => port.host === listener.host && port.port === listener.port,
	);
	if (!granted) {
		throw new ReplayResourceRuntimeBindingError(
			"replay_resource_listener_not_granted",
			"sandbox_acquisition",
			"Replay resource listener was not granted before runtime binding.",
		);
	}
	const toolEnvironment = input.scope.buildToolEnvironment(
		input.host_environment,
	);
	const shellCwdRootIds = snapshotShellCwdRootIds(
		input.shell_cwd_root_ids ?? ["workspace"],
	);
	input.scope.setShellCwdRootIds(shellCwdRootIds);
	const shellSupervisor = await ReplayProcessSupervisor.create({
		scope: input.scope,
		host_environment: input.host_environment,
		root_ids: shellCwdRootIds,
	});
	const fileMutationBoundary = await createReplayFileMutationBoundary(
		input.scope.ownedPaths.workspace,
	);
	const intervalMs = input.observation_interval_ms ?? 0;
	if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) {
		throw new ReplayResourceRuntimeBindingError(
			"replay_resource_runtime_binding_invalid",
			"sandbox_acquisition",
			"Replay resource observation interval is invalid.",
		);
	}
	input.scope.markRuntimeStarted();
	let timer: ReturnType<typeof setInterval> | undefined;
	let observation: Promise<unknown> | undefined;
	let stopping: Promise<void> | undefined;
	let stopped = false;
	const observe = () => {
		if (stopped || observation) return;
		observation = input.scope.observeNow().finally(() => {
			observation = undefined;
		});
	};
	if (intervalMs > 0) {
		timer = setInterval(observe, intervalMs);
		timer.unref?.();
	}
	const stopObservation = () => {
		stopping ??= (async () => {
			if (!stopped) {
				stopped = true;
				if (timer) clearInterval(timer);
			}
			if (observation) {
				await observation;
			}
			await input.scope.observeNow();
		})();
		return stopping;
	};
	const binding = Object.freeze({
		identity: Object.freeze({ ...input.scope.identity }),
		owned_paths: Object.freeze({ ...input.scope.ownedPaths }),
		listener,
		tool_environment: toolEnvironment,
		cancellation_signal: input.abort_signal ?? new AbortController().signal,
		shell_cwd_root_ids: shellCwdRootIds,
		shell_supervisor: shellSupervisor,
		create_session_shell_supervisor: () => shellSupervisor.fork(),
		file_mutation_boundary: fileMutationBoundary,
		stop_observation: stopObservation,
	});
	ownedSignalers.set(binding, (ref, signal) => shellSupervisor.signalOwned(ref, signal));
	runtimeBindings.add(binding);
	runtimeBindingScopes.set(binding, input.scope);
	return binding;
}

/** Observe owned children without stopping them: checkpoint refusal must precede shutdown. */
export async function observeReplayCheckpointResources(binding: ReplayResourceRuntimeBinding) {
	const scope = runtimeBindingScopes.get(binding);
	if (!scope) throw new Error("Checkpoint requires an issued Replay resource binding.");
	return scope.checkpointResourceFacts();
}

/** Parent-issued observer for its isolated host's Shells; the scope outlives host SIGKILL. */
export function createRemoteReplaySpawnObserver(binding: ReplayResourceRuntimeBinding): ProcessSupervisorSpawnObserver {
	const scope = runtimeBindingScopes.get(binding);
	if (!scope) throw new Error("Remote host requires an issued Replay resource binding.");
	let controls = remoteSignalControls.get(binding);
	if (!controls) { controls = new Map(); remoteSignalControls.set(binding, controls); }
	const held = controls;
	const observer = scope.createProcessSpawnObserver(binding.tool_environment, binding.shell_cwd_root_ids);
	return { prepareSpawn(input) {
		const prepared = observer.prepareSpawn(input);
		return { environment: prepared.environment,
			spawned(control) { prepared.spawned(control); if (control.process_ref) held.set(control.process_ref, control); },
			exited(control) { prepared.exited?.(control); if (control.process_ref && held.get(control.process_ref) === control) held.delete(control.process_ref); },
		};
	} };
}

/**
 * Records the replay runner's positive proof that AppServer close completed and
 * no request/model/background work remains. The WeakSet state is deliberately
 * not represented by a forgeable public property on the binding or an error.
 */
export function attestReplayResourceRuntimeQuiescence(
	binding: ReplayResourceRuntimeBinding,
): void {
	if (!runtimeBindings.has(binding)) {
		throw new ReplayResourceRuntimeBindingError(
			"replay_resource_runtime_binding_invalid",
			"close",
			"Replay runtime quiescence attestation requires an issued binding.",
		);
	}
	quiescentRuntimeBindings.add(binding);
}

function hasReplayResourceRuntimeQuiescenceAttestation(
	binding: ReplayResourceRuntimeBinding,
): boolean {
	return runtimeBindings.has(binding) && quiescentRuntimeBindings.has(binding);
}

export function claimReplayResourceRuntimeQuiescenceAttestation(
	binding: ReplayResourceRuntimeBinding,
): ReplayResourceRuntimeQuiescenceAttestation | undefined {
	const scope = runtimeBindingScopes.get(binding);
	if (!scope || !hasReplayResourceRuntimeQuiescenceAttestation(binding)) {
		return undefined;
	}
	const attestation = Object.freeze(Object.create(null));
	runtimeQuiescenceAttestations.set(attestation, { binding, scope });
	return attestation as ReplayResourceRuntimeQuiescenceAttestation;
}

export function isReplayResourceRuntimeQuiescenceAttestationForScope(
	value: ReplayResourceRuntimeQuiescenceAttestation | undefined,
	scope: ReplayResourceScope,
): boolean {
	if (!value || typeof value !== "object") return false;
	const state = runtimeQuiescenceAttestations.get(value as object);
	return !!(
		state &&
		state.scope === scope &&
		runtimeBindings.has(state.binding) &&
		quiescentRuntimeBindings.has(state.binding)
	);
}

export function isReplayResourceRuntimeQuiescenceAttestationForBinding(
	value: ReplayResourceRuntimeQuiescenceAttestation | undefined,
	binding: ReplayResourceRuntimeBinding | undefined,
): boolean {
	if (!value || !binding || typeof value !== "object") return false;
	const state = runtimeQuiescenceAttestations.get(value as object);
	return !!(
		state &&
		state.binding === binding &&
		runtimeBindings.has(binding) &&
		quiescentRuntimeBindings.has(binding) &&
		runtimeBindingScopes.get(binding) === state.scope
	);
}

class ReplayProcessSupervisor extends ShellProcessSupervisor {
	private constructor(
		private readonly workspaceRoot: string,
		private readonly allowedRoots: readonly string[],
		private readonly supervisorOptions: ConstructorParameters<typeof ShellProcessSupervisor>[0],
		private readonly ownedChildren: Map<string, ProcessSupervisorObservedChild>,
	) {
		super(supervisorOptions);
	}

	fork(): ReplayProcessSupervisor {
		return new ReplayProcessSupervisor(this.workspaceRoot, this.allowedRoots, this.supervisorOptions, this.ownedChildren);
	}

	static async create(input: {
		scope: ReplayResourceScope;
		host_environment?: Readonly<Record<string, string | undefined>>;
		root_ids: readonly ReplayResourceShellCwdRootId[];
	}): Promise<ReplayProcessSupervisor> {
		const workspaceRoot = await realpath(input.scope.ownedPaths.workspace);
		const allowedRoots = await Promise.all(
			input.root_ids.map((rootId) => realpath(input.scope.ownedPaths[rootId])),
		);
		const owned = new Map<string, ProcessSupervisorObservedChild>();
		const observer = input.scope.createProcessSpawnObserver(input.host_environment, input.root_ids);
		return new ReplayProcessSupervisor(workspaceRoot, allowedRoots, {
			spawnObserver: { prepareSpawn(spawn) {
				const prepared = observer.prepareSpawn(spawn);
				return { environment: prepared.environment,
					spawned(control) { prepared.spawned(control); if (control.process_ref) owned.set(control.process_ref, control); },
					exited(control) { prepared.exited?.(control); if (control.process_ref && owned.get(control.process_ref) === control) owned.delete(control.process_ref); },
				};
			} },
		}, owned);
	}

	override async runForeground(
		input: ShellExecInput,
		options: { cancellation?: ShellCancellationSignal } = {},
	): Promise<ShellSupervisorResult> {
		const normalized = await this.normalizedInput(input);
		if (!normalized.ok) return rejectedCwdResult(input);
		return super.runForeground(normalized.input, options);
	}

	override async startAsync(
		input: ShellExecInput,
		options: { processRef: string; cancellation?: ShellCancellationSignal },
	): Promise<ShellSupervisorResult> {
		const normalized = await this.normalizedInput(input);
		if (!normalized.ok) return rejectedCwdResult(input, options.processRef);
		return super.startAsync(normalized.input, options);
	}

	signalOwned(processRef: string, signal: NodeJS.Signals): void {
		const control = this.ownedChildren.get(processRef);
		if (!control || !control.isTreeAlive()) throw new Error("Source Shell process is no longer owned and live.");
		// Signal the exact observed command group so its shell wrapper cannot leave the command alive.
		process.kill(control.process_group_id ? -control.process_group_id : control.pid, signal);
	}

	private async normalizedInput(
		input: ShellExecInput,
	): Promise<
		| { ok: true; input: ShellExecInput }
		| { ok: false }
	> {
		try {
			const cwd = await resolveReplayShellCwd({
				cwd: input.cwd,
				workspace_root: this.workspaceRoot,
				allowed_roots: this.allowedRoots,
			});
			return { ok: true, input: { ...input, cwd } };
		} catch {
			return { ok: false };
		}
	}
}

export async function resolveReplayShellCwd(input: {
	cwd?: string;
	workspace_root: string;
	allowed_roots: readonly string[];
}): Promise<string> {
	const requested = input.cwd === undefined
		? input.workspace_root
		: isAbsolute(input.cwd)
			? resolve(input.cwd)
			: resolve(input.workspace_root, input.cwd);
	const normalized = await resolveThroughExistingAncestor(requested);
	if (!input.allowed_roots.some((root) => sameOrWithin(root, normalized))) {
		throw new ReplayResourceRuntimeBindingError(
			"replay_resource_shell_cwd_not_allowed",
			"runtime_action",
			"Replay resource shell cwd is outside explicit normalized roots.",
		);
	}
	return normalized;
}

async function resolveThroughExistingAncestor(path: string): Promise<string> {
	let current = resolve(path);
	const missing: string[] = [];
	while (true) {
		try {
			await lstat(current);
			const normalized = await realpath(current);
			const normalizedMetadata = await lstat(normalized);
			if (!normalizedMetadata.isDirectory()) {
				throw new Error("Replay resource shell cwd ancestor is not a directory.");
			}
			return resolve(normalized, ...missing.reverse());
		} catch (error) {
			if (safeErrorCode(error) !== "ENOENT") throw error;
			const parent = dirname(current);
			if (parent === current) throw error;
			missing.push(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
			current = parent;
		}
	}
}

function rejectedCwdResult(
	input: ShellExecInput,
	processRef?: string,
): ShellSupervisorResult {
	const empty = { text: "", bytes: 0, truncated: false };
	return {
		mode: input.mode,
		command: input.command,
		cwd: input.cwd,
		shell: input.shell,
		...(processRef ? { process_ref: processRef } : {}),
		status: "failed",
		exit_code: null,
		signal: null,
		stdout: empty,
		stderr: { ...empty },
		timed_out: false,
		duration_ms: 0,
		error: {
			code: "replay_resource_shell_cwd_not_allowed",
			message: "Replay resource shell cwd is outside explicit normalized roots.",
			retryable: false,
		},
	};
}

function snapshotShellCwdRootIds(
	values: readonly ReplayResourceShellCwdRootId[],
): readonly ReplayResourceShellCwdRootId[] {
	if (
		values.length < 1 ||
		values.length > 2 ||
		!values.includes("workspace") ||
		new Set(values).size !== values.length ||
		values.some((value) => value !== "workspace" && value !== "session")
	) {
		throw new ReplayResourceRuntimeBindingError(
			"replay_resource_runtime_binding_invalid",
			"sandbox_acquisition",
			"Replay resource shell cwd roots are invalid.",
		);
	}
	return Object.freeze([...values]);
}

function sameOrWithin(root: string, candidate: string): boolean {
	const value = relative(root, candidate);
	return value === "" ||
		(!isAbsolute(value) && value !== ".." && !value.startsWith(`..${sep}`));
}

function safeErrorCode(error: unknown): string | undefined {
	if (!error || typeof error !== "object") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(error, "code");
	return descriptor && "value" in descriptor && typeof descriptor.value === "string"
		? descriptor.value
		: undefined;
}

export function createReplayResourceExecutionAuthority(input: {
	binding: ReplayResourceRuntimeBinding;
	mode: SandboxRunMode;
	scenario_id: string;
}): ReplayResourceExecutionCapability {
	if (
		(input.mode !== "replay" && input.mode !== "record") ||
		!validIdentifier(input.scenario_id)
	) {
		throw invalidAuthority();
	}
	const capability = Object.freeze(Object.create(null)) as ReplayResourceExecutionCapability;
	authorityStates.set(capability, {
		status: "issued",
		claim: Object.freeze({
			run_id: input.binding.identity.run_id,
			attempt_id: input.binding.identity.attempt_id,
			mode: input.mode,
			scenario_id: input.scenario_id,
			binding: input.binding,
		}),
	});
	return capability;
}

export function claimReplayResourceExecutionAuthority(
	authority: unknown,
	expectedMode: SandboxRunMode,
): ReplayResourceExecutionClaim {
	if (!authority || typeof authority !== "object") throw invalidAuthority();
	const state = authorityStates.get(authority);
	if (!state || state.status !== "issued" || state.claim.mode !== expectedMode) {
		throw invalidAuthority();
	}
	state.status = "claimed";
	return state.claim;
}

export function invalidateReplayResourceExecutionAuthority(
	authority: ReplayResourceExecutionCapability,
): void {
	const state = authorityStates.get(authority);
	if (state) state.status = "invalidated";
}

export class ReplayResourceRuntimeBindingError extends Error {
	readonly code: string;
	readonly phase: string;
	readonly automaticLlmRetry = false;

	constructor(code: string, phase: string, message: string) {
		super(message);
		this.name = "ReplayResourceRuntimeBindingError";
		this.code = code;
		this.phase = phase;
	}
}

function invalidAuthority(): ReplayResourceRuntimeBindingError {
	return new ReplayResourceRuntimeBindingError(
		"sandbox_execution_capability_invalid",
		"sandbox_capability",
		"Replay resource execution capability is invalid.",
	);
}

function snapshotListener(
	value: Pick<ReplayResourcePort, "host" | "port">,
): Readonly<{ host: string; port: number }> {
	if (
		!value ||
		typeof value !== "object" ||
		typeof value.host !== "string" ||
		value.host !== "127.0.0.1" ||
		!Number.isSafeInteger(value.port) ||
		value.port < 1 ||
		value.port > 65_535
	) {
		throw new ReplayResourceRuntimeBindingError(
			"replay_resource_listener_invalid",
			"sandbox_acquisition",
			"Replay resource listener grant is invalid.",
		);
	}
	return Object.freeze({ host: value.host, port: value.port });
}

function validIdentifier(value: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}
