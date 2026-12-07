import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	readFile,
	readdir,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";

import {
	REPLAY_RESOURCE_CAPABILITY_LEVELS,
	REPLAY_RESOURCE_CAPABILITY_NAMES,
	REPLAY_RESOURCE_CONTRACT_VERSION,
	SANDBOX_CAPABILITY_NAMES,
	SANDBOX_RESOURCE_CONTRACT_VERSION,
	unsupportedCapabilityStatuses,
	type ReplayResourceAttemptOutcome,
	type ReplayResourceCapabilityReport,
	type ReplayResourceFinalReport,
	type ReplayResourceIdentity,
	type ReplayResourceObserver,
	type ReplayResourceOwnedPaths,
	type ReplayResourcePort,
	type SandboxReplayResourcePreflight,
	type SandboxRunMode,
} from "./replayResourceContract";
import { darwinReplayResourceCapabilityReport } from "./replayResourceDarwin";
import { linuxReplayResourceCapabilityReport } from "./replayResourceLinux";
import { createNativeReplayResourceObserver } from "./replayResourceObserver";
import {
	createReplayResourceExecutionAuthority,
	createReplayResourceRuntimeBinding,
	claimReplayResourceRuntimeQuiescenceAttestation,
	invalidateReplayResourceExecutionAuthority,
	type ReplayResourceExecutionCapability,
	type ReplayResourceRuntimeBinding,
} from "./replayResourceRuntimeBinding";
import {
	createReplayResourceScope,
	type ReplayResourceScopeCleanup,
} from "./replayResourceScope";
import {
	REPLAY_GIT_CONTROL_OWNER,
	type ReplayGitControlPolicy,
} from "./replayResourceGitWorktree";
import { resolveReplayComponentPath } from "./safety";

import type { ReplayWorkspaceToolDependencyInput } from "./replayResourceManifest";

type ProtectedRoot = Readonly<{ root_id: string; path: string }>;

// Match bun.lock; confinement patches are admitted only for this exact bundle.
const PROJECT_PLAYWRIGHT_VERSION = "1.60.0";
const PROJECT_PLAYWRIGHT_CORE_BUNDLE_SHA256 =
	"f74353fcb8e406756a70a6af0dfc4a5069acd577e35ec9d923ccf36ac009c2f5";

type ProjectPlaywrightRuntimeSource = Readonly<{
	project_root: string;
	test_package_directory: string;
	playwright_package_directory: string;
	core_package_directory: string;
	browser_cache_root: string;
	browser_directory: string;
}>;

export type ProductionReplayResourceAcquireInput = Readonly<{
	run_id: string;
	scenario_id: string;
	mode: SandboxRunMode;
	artifact_root: string;
	requested_loopback_ports?: number;
	/** Author checkpoint only: probe and reuse the original tool ports, never the product listener. */
	requested_loopback_port_values?: readonly number[];
	browser_runtime?: "project_playwright";
	abort_signal?: AbortSignal;
}>;

export type ProductionReplayResourceAttempt = Readonly<{
	identity: ReplayResourceIdentity;
	mode: SandboxRunMode;
	scenario_id: string;
	artifact_root: string;
	binding: ReplayResourceRuntimeBinding;
	authority: ReplayResourceExecutionCapability;
	finalize(
		outcome: ReplayResourceAttemptOutcome,
	): Promise<ReplayResourceFinalReport>;
}>;

export type ProductionReplayResourceSandboxBackend = Readonly<{
	preflight(): SandboxReplayResourcePreflight;
	acquire(input: ProductionReplayResourceAcquireInput): Promise<ProductionReplayResourceAttempt>;
}>;

export type CreateProductionReplayResourceSandboxBackendInput = Readonly<{
	platform?: NodeJS.Platform;
	architecture?: string;
	observer?: ReplayResourceObserver;
	attempt_id_factory?: () => string;
	owned_paths_factory?: (identity: ReplayResourceIdentity) => ReplayResourceOwnedPaths;
	allocate_listener?: () => Promise<Readonly<{ host: string; port: number }>>;
	protected_roots?: readonly ProtectedRoot[];
	git_worktree_root?: string;
	git_worktree_root_factory?: (input: {
		abort_signal?: AbortSignal;
	}) => Promise<string>;
	git_worktree_excluded_paths?: readonly string[];
	git_control?: ReplayGitControlPolicy;
	observation_interval_ms?: number;
	host_environment?: Readonly<Record<string, string | undefined>>;
	cleanup?: ReplayResourceScopeCleanup;
	project_playwright_runtime_source_factory?: (
		architecture: string,
	) => Promise<ProjectPlaywrightRuntimeSource> | ProjectPlaywrightRuntimeSource;
}>;

export function createProductionReplayResourceSandboxBackend(
	input: CreateProductionReplayResourceSandboxBackendInput = {},
): ProductionReplayResourceSandboxBackend {
	const platform = input.platform ?? process.platform;
	const architecture = input.architecture ?? process.arch;
	const observer = input.observer ?? createNativeReplayResourceObserver(platform);
	const preflight = createPreflight(platform, architecture, observer);
	return Object.freeze({
		preflight: () => preflight,
		async acquire(acquireInput) {
			if (!validateProductionReplayResourcePreflight(preflight)) {
				throw new ReplayResourceBackendError(
					"replay_resource_backend_malformed",
					"sandbox_preflight",
					"Replay resource backend preflight is malformed.",
				);
			}
			if (preflight.status !== "supported" || !observer) {
				throw new ReplayResourceBackendError(
					"replay_resource_backend_unsupported",
					"sandbox_preflight",
					"Replay resource supervision is unsupported on this host.",
					preflight,
				);
			}
			const request = snapshotAcquireInput(acquireInput);
			const identity = Object.freeze({
				run_id: request.run_id,
				attempt_id: validateIdentifier(
					(input.attempt_id_factory ?? defaultAttemptId)(),
					"attempt_id",
				),
			});
			const ownedPaths = (input.owned_paths_factory ?? defaultOwnedPaths)(identity);
			assertArtifactOutsideOwnedPaths(request.artifact_root, ownedPaths);
			const generatedPaths = generatedAttemptPaths(request, identity.attempt_id);
			if (generatedPaths.some((path) => existsSync(path))) {
				throw new ReplayResourceBackendError(
					"replay_resource_generated_destination_exists",
					"sandbox_acquisition",
					"Replay generated destination already exists.",
					preflight,
				);
			}
			const gitWorktreeRoot = input.git_worktree_root ??
				(await input.git_worktree_root_factory?.({
					abort_signal: request.abort_signal,
				}));
			if (
				input.git_control &&
				input.git_control.owner !== REPLAY_GIT_CONTROL_OWNER
			) {
				throw new ReplayResourceBackendError(
					"replay_resource_control_owner_invalid",
					"sandbox_acquisition",
					"Replay Git control owner is invalid.",
					preflight,
				);
			}
			const gitControl: ReplayGitControlPolicy = Object.freeze({
				owner: REPLAY_GIT_CONTROL_OWNER,
				timeout_ms: input.git_control?.timeout_ms ?? 2_000,
				abort_signal: request.abort_signal,
			});
			let binding: ReplayResourceRuntimeBinding | undefined;
			let authority: ReplayResourceExecutionCapability | undefined;
			let scope: Awaited<ReturnType<typeof createReplayResourceScope>> | undefined;
			const cleanup = request.browser_runtime === "project_playwright"
				? createProjectPlaywrightCleanup(input.cleanup)
				: input.cleanup;
			try {
				// Scope creation is the first side effect. Port allocation and every
				// runtime/input/artifact action happen only after it is active.
				const scopeAcquisition = createReplayResourceScope({
					identity,
					owned_paths: ownedPaths,
					protected_roots: input.protected_roots,
					...(gitWorktreeRoot
						? {
								git_worktree: {
									repository_root: gitWorktreeRoot,
									excluded_paths: [
										...(input.git_worktree_excluded_paths ?? []),
										...generatedPaths,
										...Object.values(ownedPaths),
									],
									generated_paths: generatedPaths,
									artifact_root: request.artifact_root,
									control: gitControl,
								},
							}
						: {}),
					observer,
					cleanup,
				}).then((createdScope) => {
					scope = createdScope;
					return createdScope;
				});
				scope = await withAcquisitionBudget(
					scopeAcquisition,
					request.abort_signal,
					10_000,
				);
				if (request.browser_runtime === "project_playwright") {
					await withAcquisitionBudget(
						provisionProjectPlaywrightRuntime({
							owned_paths: scope.ownedPaths,
							platform,
							architecture,
							register_dependencies: entries => scope!.registerWorkspaceToolDependencies(entries),
							source_factory:
								input.project_playwright_runtime_source_factory,
						}),
						request.abort_signal,
						10_000,
					);
				}
				const allocateListener =
					input.allocate_listener ?? allocateLoopbackListenerIdentity;
				const productListener = await allocateReplayListener({
					allocate_listener: allocateListener,
					abort_signal: request.abort_signal,
				});
				const toolListeners: Readonly<{ host: string; port: number }>[] = [];
				for (
					let index = 0;
					index < (request.requested_loopback_ports ?? 0);
					index += 1
				) {
					toolListeners.push(
						await allocateReplayListener({
							allocate_listener: request.requested_loopback_port_values
								? () => allocateLoopbackListenerIdentity(request.requested_loopback_port_values![index]) : allocateListener,
							abort_signal: request.abort_signal,
						}),
					);
				}
				assertDistinctListeners([productListener, ...toolListeners], preflight);
				const portGrants: ReplayResourcePort[] =
					request.requested_loopback_ports === undefined
						? [{ ...productListener, environment_variable: "NIMBLINGS_REPLAY_PORT" }]
						: [
								productListener,
								...toolListeners.map((toolListener, index) => ({
									...toolListener,
									environment_variable: toolPortEnvironmentVariable(index),
								})),
							];
				for (const portGrant of portGrants) {
					scope.declareAndGrantPort(portGrant);
				}
				await withAcquisitionBudget(
					symlink(scope.ownedPaths.session, join(scope.ownedPaths.workspace, ".nimblings")),
					request.abort_signal,
					2_000,
				);
				binding = await createReplayResourceRuntimeBinding({
					scope,
					listener: productListener,
					observation_interval_ms: input.observation_interval_ms,
					host_environment: input.host_environment,
					abort_signal: request.abort_signal,
					shell_cwd_root_ids: ["workspace", "session"],
				});
				authority = createReplayResourceExecutionAuthority({
					binding,
					mode: request.mode,
					scenario_id: request.scenario_id,
				});
				return createAttempt({
					identity,
					request,
					binding,
					authority,
					scope,
				});
			} catch (error) {
				if (authority) invalidateReplayResourceExecutionAuthority(authority);
				await binding?.stop_observation().catch(() => undefined);
				const resourceReport = scope
					? await scope.finalize("failed").catch(() => undefined)
					: undefined;
				if (error instanceof ReplayResourceBackendError) {
					throw new ReplayResourceBackendError(
						error.code,
						error.phase,
						error.message,
						error.capabilityProfile ?? preflight,
						resourceReport ?? error.resourceReport,
					);
				}
				throw new ReplayResourceBackendError(
					"replay_resource_backend_acquisition_failed",
					"sandbox_acquisition",
					"Replay resource scope acquisition failed.",
					preflight,
					resourceReport,
				);
			}
		},
	});
}

export function validateProductionReplayResourcePreflight(
	value: unknown,
): value is SandboxReplayResourcePreflight {
	try {
		const root = ownDataRecord(value);
		if (!hasExactKeys(root, ["capability_record", "schema_version", "status"])) {
			return false;
		}
		if (
			root.schema_version !== SANDBOX_RESOURCE_CONTRACT_VERSION ||
			(root.status !== "supported" && root.status !== "unsupported")
		) return false;
		const record = ownDataRecord(root.capability_record);
		if (!hasExactKeys(record, [
			"backend_id",
			"backend_kind",
			"backend_version",
			"legacy_linux_capabilities",
			"resource_capabilities",
			"schema_version",
			"supported_targets",
		])) return false;
		if (
			record.schema_version !== SANDBOX_RESOURCE_CONTRACT_VERSION ||
			record.backend_version !== "1" ||
			(record.backend_kind !== "darwin_replay_resource" &&
				record.backend_kind !== "linux_replay_resource" &&
				record.backend_kind !== "unavailable") ||
			typeof record.backend_id !== "string" ||
			!validIdentifierText(record.backend_id)
		) return false;
		if ((root.status === "supported") !== (record.backend_kind !== "unavailable")) return false;
		const expectedHost = record.backend_kind === "linux_replay_resource" ? "linux" : "darwin";
		const targets = ownDataArray(record.supported_targets);
		for (const targetValue of targets) {
			const target = ownDataRecord(targetValue);
			if (
				!hasExactKeys(target, ["architecture", "host"]) ||
				typeof target.host !== "string" ||
				typeof target.architecture !== "string" ||
				!validIdentifierText(target.host) ||
				!validIdentifierText(target.architecture)
			) {
				return false;
			}
		}
		if (
			root.status === "supported"
				? targets.length !== 1 || ownDataRecord(targets[0]).host !== expectedHost
				: targets.length !== 0
		) return false;
		const resource = ownDataRecord(record.resource_capabilities);
		if (!hasExactKeys(resource, ["adapter", "capabilities", "schema_version"])) {
			return false;
		}
		const expectedResource = root.status === "unsupported"
			? unavailableCapabilityReport()
			: expectedHost === "linux"
				? linuxReplayResourceCapabilityReport()
				: darwinReplayResourceCapabilityReport();
		if (resource.schema_version !== REPLAY_RESOURCE_CONTRACT_VERSION || resource.adapter !== expectedResource.adapter) return false;
		const capabilities = ownDataRecord(resource.capabilities);
		if (!hasExactKeys(capabilities, [...REPLAY_RESOURCE_CAPABILITY_NAMES])) {
			return false;
		}
		for (const name of REPLAY_RESOURCE_CAPABILITY_NAMES) {
			if (!REPLAY_RESOURCE_CAPABILITY_LEVELS.includes(capabilities[name] as never)) {
				return false;
			}
			if (capabilities[name] !== expectedResource.capabilities[name]) return false;
		}
		const legacy = ownDataRecord(record.legacy_linux_capabilities);
		if (!hasExactKeys(legacy, [...SANDBOX_CAPABILITY_NAMES])) return false;
		for (const name of SANDBOX_CAPABILITY_NAMES) {
			if (legacy[name] !== "unsupported") return false;
		}
		return true;
	} catch {
		return false;
	}
}

export class ReplayResourceBackendError extends Error {
	readonly code: string;
	readonly phase: string;
	readonly automaticLlmRetry = false;
	readonly capabilityProfile?: SandboxReplayResourcePreflight;
	readonly resourceReport?: ReplayResourceFinalReport;

	constructor(
		code: string,
		phase: string,
		message: string,
		capabilityProfile?: SandboxReplayResourcePreflight,
		resourceReport?: ReplayResourceFinalReport,
	) {
		super(message);
		this.name = "ReplayResourceBackendError";
		this.code = code;
		this.phase = phase;
		this.capabilityProfile = capabilityProfile;
		this.resourceReport = resourceReport;
	}
}

function createAttempt(input: {
	identity: ReplayResourceIdentity;
	request: ReturnType<typeof snapshotAcquireInput>;
	binding: ReplayResourceRuntimeBinding;
	authority: ReplayResourceExecutionCapability;
	scope: Awaited<ReturnType<typeof createReplayResourceScope>>;
}): ProductionReplayResourceAttempt {
	let finalization: Promise<ReplayResourceFinalReport> | undefined;
	const finalize = (
		outcome: ReplayResourceAttemptOutcome,
	) => {
		if (!finalization) {
			invalidateReplayResourceExecutionAuthority(input.authority);
			finalization = (async () => {
				try {
					await input.binding.stop_observation();
				} catch {
					return input.scope.finalize(outcome);
				}
				return input.scope.finalize(
					outcome,
					claimReplayResourceRuntimeQuiescenceAttestation(input.binding),
				);
			})();
		}
		return finalization;
	};
	return Object.freeze({
		identity: input.identity,
		mode: input.request.mode,
		scenario_id: input.request.scenario_id,
		artifact_root: input.request.artifact_root,
		binding: input.binding,
		authority: input.authority,
		finalize,
	});
}

function generatedAttemptPaths(
	request: ReturnType<typeof snapshotAcquireInput>,
	attemptId: string,
): readonly string[] {
	const runtimeDestination = request.mode === "record"
		? resolveReplayComponentPath(request.artifact_root, [
				{ value: request.run_id, label: "run_id" },
				{ value: "candidate-recording", label: "candidate directory" },
			])
		: resolveReplayComponentPath(request.artifact_root, [
				{ value: request.run_id, label: "run_id" },
				{ value: request.scenario_id, label: "scenario_id" },
			]);
	const reportDestination = resolveReplayComponentPath(request.artifact_root, [
		{ value: request.run_id, label: "run_id" },
		{ value: "resource-reports", label: "resource report directory" },
		{ value: request.scenario_id, label: "resource report scenario" },
		{ value: attemptId, label: "attempt_id" },
	]);
	return Object.freeze([runtimeDestination, reportDestination]);
}

async function withAcquisitionBudget<T>(
	promise: Promise<T>,
	abortSignal: AbortSignal | undefined,
	milliseconds: number,
): Promise<T> {
	let terminalError: ReplayResourceBackendError | undefined;
	const onAbort = () => {
		terminalError ??= new ReplayResourceBackendError(
			"replay_resource_timeout",
			"timeout",
			"Replay resource acquisition was cancelled.",
		);
	};
	if (abortSignal?.aborted) onAbort();
	else abortSignal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => {
		terminalError ??= new ReplayResourceBackendError(
			"replay_resource_acquisition_timeout",
			"sandbox_acquisition",
			"Replay resource acquisition exceeded its budget.",
		);
	}, milliseconds);
	try {
		const value = await promise;
		if (terminalError) throw terminalError;
		return value;
	} catch (error) {
		throw terminalError ?? error;
	} finally {
		clearTimeout(timer);
		abortSignal?.removeEventListener("abort", onAbort);
	}
}

function createPreflight(
	platform: NodeJS.Platform,
	architecture: string,
	observer: ReplayResourceObserver | undefined,
): SandboxReplayResourcePreflight {
	const supported = (platform === "darwin" || platform === "linux") && observer !== undefined;
	const resourceCapabilities = supported
		? snapshotCapabilityReport(observer.capabilityReport())
		: unavailableCapabilityReport();
	return deepFreeze({
		schema_version: SANDBOX_RESOURCE_CONTRACT_VERSION,
		status: supported ? "supported" : "unsupported",
		capability_record: {
			schema_version: SANDBOX_RESOURCE_CONTRACT_VERSION,
			backend_id: supported ? `nimblings-${platform}-replay-resource` : "unavailable",
			backend_kind: supported ? `${platform}_replay_resource` : "unavailable",
			backend_version: "1",
			supported_targets: supported
				? [{ host: platform, architecture }]
				: [],
			resource_capabilities: resourceCapabilities,
			legacy_linux_capabilities: unsupportedCapabilityStatuses(),
		},
	}) as SandboxReplayResourcePreflight;
}

function snapshotCapabilityReport(
	value: ReplayResourceCapabilityReport,
): ReplayResourceCapabilityReport {
	const capabilities = {} as Record<
		(typeof REPLAY_RESOURCE_CAPABILITY_NAMES)[number],
		(typeof REPLAY_RESOURCE_CAPABILITY_LEVELS)[number]
	>;
	for (const name of REPLAY_RESOURCE_CAPABILITY_NAMES) {
		capabilities[name] = value.capabilities[name];
	}
	return deepFreeze({
		schema_version: REPLAY_RESOURCE_CONTRACT_VERSION,
		adapter: value.adapter,
		capabilities,
	});
}

function unavailableCapabilityReport(): ReplayResourceCapabilityReport {
	return deepFreeze({
		schema_version: REPLAY_RESOURCE_CONTRACT_VERSION,
		adapter: "unavailable",
		capabilities: Object.fromEntries(
			REPLAY_RESOURCE_CAPABILITY_NAMES.map((name) => [name, "unsupported"]),
		) as ReplayResourceCapabilityReport["capabilities"],
	});
}

function snapshotAcquireInput(value: ProductionReplayResourceAcquireInput) {
	const runId = validateIdentifier(value.run_id, "run_id");
	const scenarioId = validateIdentifier(value.scenario_id, "scenario_id");
	const requestedLoopbackPorts = value.requested_loopback_ports;
	const browserRuntime = value.browser_runtime;
	const exactPorts = value.requested_loopback_port_values;
	if (exactPorts !== undefined && (exactPorts.length !== requestedLoopbackPorts || new Set(exactPorts).size !== exactPorts.length || exactPorts.some(port => !Number.isSafeInteger(port) || port < 1 || port > 65_535)))
		throw new ReplayResourceBackendError("replay_resource_request_invalid", "sandbox_acquisition", "Checkpoint tool port identities are invalid.");
	if (
		requestedLoopbackPorts !== undefined &&
		(!Number.isSafeInteger(requestedLoopbackPorts) ||
			requestedLoopbackPorts < 0 ||
			requestedLoopbackPorts > 64)
	) {
		throw new ReplayResourceBackendError(
			"replay_resource_request_invalid",
			"sandbox_acquisition",
			"Replay resource requested loopback port count is invalid.",
		);
	}
	if (value.mode !== "replay" && value.mode !== "record") {
		throw new ReplayResourceBackendError(
			"replay_resource_request_invalid",
			"sandbox_acquisition",
			"Replay resource mode is invalid.",
		);
	}
	if (
		browserRuntime !== undefined &&
		(browserRuntime !== "project_playwright" || value.mode !== "replay")
	) {
		throw new ReplayResourceBackendError(
			"replay_resource_request_invalid",
			"sandbox_acquisition",
			"Replay browser runtime request is invalid.",
		);
	}
	if (!isAbsolute(value.artifact_root) || resolve(value.artifact_root) !== value.artifact_root) {
		throw new ReplayResourceBackendError(
			"replay_resource_request_invalid",
			"sandbox_acquisition",
			"Replay resource artifact root is invalid.",
		);
	}
	return Object.freeze({
		run_id: runId,
		scenario_id: scenarioId,
		mode: value.mode,
		artifact_root: value.artifact_root,
		...(exactPorts ? { requested_loopback_port_values: Object.freeze([...exactPorts]) } : {}),
		...(requestedLoopbackPorts === undefined
			? {}
			: { requested_loopback_ports: requestedLoopbackPorts }),
		...(browserRuntime === undefined
			? {}
			: { browser_runtime: browserRuntime }),
		abort_signal: value.abort_signal,
	});
}

async function provisionProjectPlaywrightRuntime(input: {
	register_dependencies(entries: readonly ReplayWorkspaceToolDependencyInput[]): Promise<void>;
	owned_paths: ReplayResourceOwnedPaths;
	platform: NodeJS.Platform;
	architecture: string;
	source_factory?: (
		architecture: string,
	) => Promise<ProjectPlaywrightRuntimeSource> | ProjectPlaywrightRuntimeSource;
}): Promise<void> {
	let unresolvedSource: unknown;
	try {
		unresolvedSource = await (input.source_factory
			? input.source_factory(input.architecture)
			: resolveInstalledProjectPlaywrightRuntime(input.platform, input.architecture));
	} catch (error) {
		if (error instanceof ReplayResourceBackendError) throw error;
		throw projectPlaywrightRuntimeUnavailable();
	}
	const source = await validateProjectPlaywrightRuntimeSource(
		unresolvedSource,
		input.platform,
		input.architecture,
	);
	const budget = { entries: 0, bytes: 0 };
	const nodeModules = join(input.owned_paths.workspace, "node_modules");
	const playwrightScope = join(nodeModules, "@playwright");
	const workspaceEntries: ReplayWorkspaceToolDependencyInput[] = [];
	const recordPackage = (sourcePackage: ReplayWorkspaceToolDependencyInput["source_package"]) => (path: string) => {
		workspaceEntries.push({ path: relative(input.owned_paths.workspace, path).split(sep).join("/"), producer: "project_playwright", source_package: sourcePackage, source_version: PROJECT_PLAYWRIGHT_VERSION, reason: "tool_provisioned_dependency" });
	};
	const browserCache = projectBrowserCache(input.platform, input.owned_paths.home);
	await mkdir(playwrightScope, { recursive: true, mode: 0o700 });
	recordPackage("project_playwright")(nodeModules);
	recordPackage("project_playwright")(playwrightScope);
	await cloneReadOnlyTree(
		source.test_package_directory,
		join(playwrightScope, "test"),
		budget, true, recordPackage("@playwright/test"),
	);
	await cloneReadOnlyTree(
		source.playwright_package_directory,
		join(nodeModules, "playwright"),
		budget, true, recordPackage("playwright"),
	);
	const clonedCorePackage = join(nodeModules, "playwright-core");
	await cloneReadOnlyTree(
		source.core_package_directory,
		clonedCorePackage,
		budget,
		false, recordPackage("playwright-core"),
	);
	await applyProjectPlaywrightConfinement(clonedCorePackage, input.owned_paths.tmpdir);
	await sealReadOnlyTree(clonedCorePackage);
	await chmod(playwrightScope, 0o555);
	await chmod(nodeModules, 0o555);
	await mkdir(browserCache, { recursive: true, mode: 0o700 });
	await cloneReadOnlyTree(
		source.browser_directory,
		join(browserCache, basename(source.browser_directory)),
		budget,
	);
	await chmod(browserCache, 0o555);
	await input.register_dependencies(workspaceEntries);
}

async function resolveInstalledProjectPlaywrightRuntime(
	platform: NodeJS.Platform,
	architecture: string,
): Promise<ProjectPlaywrightRuntimeSource> {
	if (architecture !== "arm64" && architecture !== "x64") {
		throw projectPlaywrightRuntimeUnavailable();
	}
	try {
		const projectRoot = await realpath(
			resolve(import.meta.dirname, "../../../../.."),
		);
		const rootRequire = createRequire(import.meta.url);
		const testPackageJson = rootRequire.resolve(
			"@playwright/test/package.json",
		);
		const playwrightPackageJson = createRequire(testPackageJson).resolve(
			"playwright/package.json",
		);
		const corePackageJson = createRequire(playwrightPackageJson).resolve(
			"playwright-core/package.json",
		);
		const corePackageDirectory = dirname(corePackageJson);
		const browsers = await readPlainJsonRecord(
			join(corePackageDirectory, "browsers.json"),
			1024 * 1024,
		);
		const revision = projectChromiumHeadlessShellRevision(browsers);
		const configuredCache = process.env.PLAYWRIGHT_BROWSERS_PATH;
		const browserCacheRoot = configuredCache === "0"
			? join(corePackageDirectory, ".local-browsers")
			: configuredCache ? resolve(configuredCache) : projectBrowserCache(platform, homedir(), process.env.XDG_CACHE_HOME);
		return {
			project_root: projectRoot,
			test_package_directory: dirname(testPackageJson),
			playwright_package_directory: dirname(playwrightPackageJson),
			core_package_directory: corePackageDirectory,
			browser_cache_root: browserCacheRoot,
			browser_directory: join(
				browserCacheRoot,
				`chromium_headless_shell-${revision}`,
			),
		};
	} catch {
		throw projectPlaywrightRuntimeUnavailable();
	}
}

async function validateProjectPlaywrightRuntimeSource(
	value: unknown,
	platform: NodeJS.Platform,
	architecture: string,
): Promise<ProjectPlaywrightRuntimeSource> {
	if (architecture !== "arm64" && architecture !== "x64") {
		throw projectPlaywrightRuntimeMalformed();
	}
	let source: Record<string, unknown>;
	try {
		source = ownDataRecord(value);
	} catch {
		throw projectPlaywrightRuntimeMalformed();
	}
	if (
		!hasExactKeys(source, [
			"browser_cache_root",
			"browser_directory",
			"core_package_directory",
			"playwright_package_directory",
			"project_root",
			"test_package_directory",
		]) ||
		Object.values(source).some(
			(path) =>
				typeof path !== "string" ||
				!isAbsolute(path) ||
				resolve(path) !== path,
		)
	) {
		throw projectPlaywrightRuntimeMalformed();
	}
	const projectRoot = await realPlainDirectory(source.project_root as string);
	const testPackageDirectory = await realPlainDirectory(
		source.test_package_directory as string,
	);
	const playwrightPackageDirectory = await realPlainDirectory(
		source.playwright_package_directory as string,
	);
	const corePackageDirectory = await realPlainDirectory(
		source.core_package_directory as string,
	);
	const browserCacheRoot = await realPlainDirectory(
		source.browser_cache_root as string,
	);
	const browserDirectory = await realPlainDirectory(
		source.browser_directory as string,
	);
	if (
		!sameOrWithin(projectRoot, testPackageDirectory) ||
		!sameOrWithin(projectRoot, playwrightPackageDirectory) ||
		!sameOrWithin(projectRoot, corePackageDirectory) ||
		!sameOrWithin(browserCacheRoot, browserDirectory)
	) {
		throw projectPlaywrightRuntimeMalformed();
	}
	const testPackage = await readPlainJsonRecord(
		join(testPackageDirectory, "package.json"),
		64 * 1024,
	);
	const playwrightPackage = await readPlainJsonRecord(
		join(playwrightPackageDirectory, "package.json"),
		64 * 1024,
	);
	const corePackage = await readPlainJsonRecord(
		join(corePackageDirectory, "package.json"),
		64 * 1024,
	);
	const version = testPackage.version;
	let testDependencies: Record<string, unknown>;
	let playwrightDependencies: Record<string, unknown>;
	try {
		testDependencies = ownDataRecord(testPackage.dependencies);
		playwrightDependencies = ownDataRecord(playwrightPackage.dependencies);
	} catch {
		throw projectPlaywrightRuntimeMalformed();
	}
	if (
		testPackage.name !== "@playwright/test" ||
		playwrightPackage.name !== "playwright" ||
		corePackage.name !== "playwright-core" ||
		version !== PROJECT_PLAYWRIGHT_VERSION ||
		playwrightPackage.version !== version ||
		corePackage.version !== version ||
		testDependencies.playwright !== version ||
		playwrightDependencies["playwright-core"] !== version
	) {
		throw projectPlaywrightRuntimeMalformed();
	}
	for (const entrypoint of [
		join(testPackageDirectory, "index.js"),
		join(playwrightPackageDirectory, "index.js"),
		join(corePackageDirectory, "index.js"),
		join(corePackageDirectory, "lib", "coreBundle.js"),
	]) {
		await requirePlainRegularFile(entrypoint);
	}
	const browsers = await readPlainJsonRecord(
		join(corePackageDirectory, "browsers.json"),
		1024 * 1024,
	);
	const revision = projectChromiumHeadlessShellRevision(browsers);
	if (
		browserDirectory !==
			await realpath(join(browserCacheRoot, `chromium_headless_shell-${revision}`))
				.catch(() => "")
	) {
		throw projectPlaywrightRuntimeMalformed();
	}
	await requirePlainRegularFile(join(browserDirectory, "INSTALLATION_COMPLETE"));
	await requirePlainRegularFile(join(browserDirectory, "DEPENDENCIES_VALIDATED"));
	const executable = await requirePlainRegularFile(
		join(
			browserDirectory,
			platform === "linux" ? "chrome-headless-shell-linux64" : `chrome-headless-shell-mac-${architecture}`,
			"chrome-headless-shell",
		),
	);
	if ((executable.mode & 0o111) === 0) {
		throw projectPlaywrightRuntimeMalformed();
	}
	return Object.freeze({
		project_root: projectRoot,
		test_package_directory: testPackageDirectory,
		playwright_package_directory: playwrightPackageDirectory,
		core_package_directory: corePackageDirectory,
		browser_cache_root: browserCacheRoot,
		browser_directory: browserDirectory,
	});
}

function projectBrowserCache(platform: NodeJS.Platform, home: string, linuxCache?: string): string {
	return platform === "linux"
		? join(linuxCache || join(home, ".cache"), "ms-playwright")
		: join(home, "Library", "Caches", "ms-playwright");
}

function projectChromiumHeadlessShellRevision(
	browsers: Record<string, unknown>,
): string {
	if (!Array.isArray(browsers.browsers)) {
		throw projectPlaywrightRuntimeMalformed();
	}
	const matches = browsers.browsers.filter((entry) => {
		try {
			return ownDataRecord(entry).name === "chromium-headless-shell";
		} catch {
			return false;
		}
	});
	if (matches.length !== 1) throw projectPlaywrightRuntimeMalformed();
	const browser = ownDataRecord(matches[0]);
	if (
		typeof browser.revision !== "string" ||
		!/^[1-9]\d{0,9}$/.test(browser.revision)
	) {
		throw projectPlaywrightRuntimeMalformed();
	}
	return browser.revision;
}

async function readPlainJsonRecord(
	path: string,
	maximumBytes: number,
): Promise<Record<string, unknown>> {
	const status = await requirePlainRegularFile(path);
	if (status.size > maximumBytes) throw projectPlaywrightRuntimeMalformed();
	try {
		return ownDataRecord(JSON.parse(await readFile(path, "utf8")));
	} catch {
		throw projectPlaywrightRuntimeMalformed();
	}
}

async function realPlainDirectory(path: string): Promise<string> {
	try {
		const status = await lstat(path);
		if (!status.isDirectory() || status.isSymbolicLink()) {
			throw projectPlaywrightRuntimeMalformed();
		}
		return await realpath(path);
	} catch (error) {
		if (error instanceof ReplayResourceBackendError) throw error;
		throw projectPlaywrightRuntimeMalformed();
	}
}

async function requirePlainRegularFile(path: string) {
	try {
		const status = await lstat(path);
		if (!status.isFile() || status.isSymbolicLink()) {
			throw projectPlaywrightRuntimeMalformed();
		}
		return status;
	} catch (error) {
		if (error instanceof ReplayResourceBackendError) throw error;
		throw projectPlaywrightRuntimeMalformed();
	}
}

async function cloneReadOnlyTree(
	source: string,
	destination: string,
	budget: { entries: number; bytes: number },
	sealReadOnly = true,
	record?: (path: string) => void,
): Promise<void> {
	const status = await lstat(source).catch(() => {
		throw projectPlaywrightRuntimeMalformed();
	});
	budget.entries += 1;
	if (budget.entries > 4_096) throw projectPlaywrightRuntimeMalformed();
	if (status.isSymbolicLink()) throw projectPlaywrightRuntimeMalformed();
	if (status.isDirectory()) {
		await mkdir(destination, { mode: 0o700 });
		const entries = await readdir(source, { withFileTypes: true });
		entries.sort((left, right) => left.name.localeCompare(right.name));
		for (const entry of entries) {
			await cloneReadOnlyTree(
				join(source, entry.name),
				join(destination, entry.name),
				budget,
				sealReadOnly, record,
			);
		}
		if (sealReadOnly) await chmod(destination, 0o555);
		record?.(destination);
		return;
	}
	if (!status.isFile()) throw projectPlaywrightRuntimeMalformed();
	budget.bytes += status.size;
	if (budget.bytes > 512 * 1024 * 1024) {
		throw projectPlaywrightRuntimeMalformed();
	}
	await copyFile(source, destination, fsConstants.COPYFILE_FICLONE);
	const executable = (status.mode & 0o111) !== 0;
	const readOnlyMode = executable ? 0o555 : 0o444;
	const writableMode = executable ? 0o700 : 0o600;
	await chmod(destination, sealReadOnly ? readOnlyMode : writableMode);
	record?.(destination);
}

async function applyProjectPlaywrightConfinement(
	corePackageDirectory: string,
	ownedTmpdir: string,
): Promise<void> {
	const bundlePath = join(corePackageDirectory, "lib", "coreBundle.js");
	const bundle = await readFile(bundlePath, "utf8").catch(() => {
		throw projectPlaywrightRuntimeMalformed();
	});
	if (
		createHash("sha256").update(bundle).digest("hex") !==
			PROJECT_PLAYWRIGHT_CORE_BUNDLE_SHA256
	) {
		throw projectPlaywrightRuntimeMalformed();
	}
	const detachedSource = 'detached: process.platform !== "win32",';
	const detachedReplacement = "detached: false,";
	const groupKillSource =
		'process.kill(-spawnedProcess.pid, "SIGKILL");';
	const directKillReplacement =
		'process.kill(spawnedProcess.pid, "SIGKILL");';
	const launchSource = "async _prepareToLaunch(options2, isPersistent, userDataDir) {";
	// The explicit project_playwright policy supplies only the project's headless
	// Chromium. Captured scripts may still name the author's installed Chrome;
	// honor their checks without launching a system browser.
	const launchReplacement = `${launchSource}
        if (this._name !== "chromium") throw new Error("Replay project runtime requires Chromium");
        const replayOwnedTmpdir = ${JSON.stringify(ownedTmpdir)};
        if (userDataDir) {
          const relativeProfile = import_path24.default.relative(replayOwnedTmpdir, userDataDir);
          if (relativeProfile === ".." || relativeProfile.startsWith(".." + import_path24.default.sep) || import_path24.default.isAbsolute(relativeProfile))
            throw new Error("Replay browser profile must stay inside owned tmpdir");
        }
        options2 = { ...options2, executablePath: undefined, channel: undefined, headless: true,
          ignoreDefaultArgs: undefined, ignoreAllDefaultArgs: false, artifactsDir: undefined,
          args: [...(options2.args || []).filter(arg => !/^(--user-data-dir|--enable-background-networking|--enable-component-update)(=|$)/.test(arg)),
            "--disable-background-networking", "--disable-component-update"] };
`;
	const artifactsSource = 'import_os10.default.tmpdir(), "playwright-artifacts-"';
	const profileSource = 'import_os10.default.tmpdir(), `playwright_${this._name}dev_profile-`';
	if (
		countExactOccurrences(bundle, detachedSource) !== 1 ||
		countExactOccurrences(bundle, groupKillSource) !== 1 ||
		[launchSource, artifactsSource, profileSource].some(source => countExactOccurrences(bundle, source) !== 1)
	) {
		throw projectPlaywrightRuntimeMalformed();
	}
	await writeFile(
		bundlePath,
		bundle
			.replace(detachedSource, detachedReplacement)
			.replace(groupKillSource, directKillReplacement)
			.replace(launchSource, launchReplacement)
			.replace(artifactsSource, 'replayOwnedTmpdir, "playwright-artifacts-"')
			.replace(profileSource, 'replayOwnedTmpdir, `playwright_${this._name}dev_profile-`'),
		{ encoding: "utf8", mode: 0o600 },
	);
}

function countExactOccurrences(value: string, needle: string): number {
	return value.split(needle).length - 1;
}

async function sealReadOnlyTree(path: string): Promise<void> {
	const status = await lstat(path).catch(() => {
		throw projectPlaywrightRuntimeMalformed();
	});
	if (status.isSymbolicLink()) throw projectPlaywrightRuntimeMalformed();
	if (status.isDirectory()) {
		const entries = await readdir(path, { withFileTypes: true });
		for (const entry of entries) {
			await sealReadOnlyTree(join(path, entry.name));
		}
		await chmod(path, 0o555);
		return;
	}
	if (!status.isFile()) throw projectPlaywrightRuntimeMalformed();
	await chmod(path, (status.mode & 0o111) === 0 ? 0o444 : 0o555);
}

function createProjectPlaywrightCleanup(
	delegate: ReplayResourceScopeCleanup | undefined,
): ReplayResourceScopeCleanup {
	return {
		async remove_owned_path(path) {
			await makeOwnedDirectoriesWritable(path);
			if (delegate?.remove_owned_path) {
				await delegate.remove_owned_path(path);
				return;
			}
			await rm(path, { recursive: true, force: true });
		},
	};
}

async function makeOwnedDirectoriesWritable(path: string): Promise<void> {
	let status: Awaited<ReturnType<typeof lstat>>;
	try {
		status = await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (!status.isDirectory() || status.isSymbolicLink()) return;
	await chmod(path, 0o700);
	const entries = await readdir(path, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isDirectory() && !entry.isSymbolicLink()) {
			await makeOwnedDirectoriesWritable(join(path, entry.name));
		}
	}
}

function projectPlaywrightRuntimeUnavailable(): ReplayResourceBackendError {
	return new ReplayResourceBackendError(
		"replay_project_playwright_runtime_unavailable",
		"sandbox_acquisition",
		"The requested project Playwright runtime is unavailable.",
	);
}

function projectPlaywrightRuntimeMalformed(): ReplayResourceBackendError {
	return new ReplayResourceBackendError(
		"replay_project_playwright_runtime_malformed",
		"sandbox_acquisition",
		"The requested project Playwright runtime is malformed.",
	);
}

async function allocateReplayListener(input: {
	allocate_listener: () => Promise<Readonly<{ host: string; port: number }>>;
	abort_signal?: AbortSignal;
}): Promise<Readonly<{ host: string; port: number }>> {
	return snapshotListener(
		await withAcquisitionBudget(
			input.allocate_listener(),
			input.abort_signal,
			2_000,
		),
	);
}

function assertDistinctListeners(
	listeners: readonly Readonly<{ host: string; port: number }>[],
	preflight: SandboxReplayResourcePreflight,
): void {
	const identities = new Set(
		listeners.map((listener) => `${listener.host}:${listener.port}`),
	);
	if (identities.size !== listeners.length) {
		throw new ReplayResourceBackendError(
			"replay_resource_listener_duplicate",
			"sandbox_acquisition",
			"Replay resource listener identities must be distinct.",
			preflight,
		);
	}
}

function toolPortEnvironmentVariable(index: number): string {
	return index === 0
		? "NIMBLINGS_REPLAY_PORT"
		: `NIMBLINGS_REPLAY_PORT_${index + 1}`;
}

function defaultAttemptId(): string {
	return `attempt-${randomUUID()}`;
}

function defaultOwnedPaths(identity: ReplayResourceIdentity): ReplayResourceOwnedPaths {
	const prefix = `nimblings-replay-${identity.run_id}-${identity.attempt_id}`;
	return {
		workspace: join(tmpdir(), `${prefix}-workspace`),
		session: join(tmpdir(), `${prefix}-session`),
		home: join(tmpdir(), `${prefix}-home`),
		tmpdir: join(tmpdir(), `${prefix}-tmpdir`),
	};
}

function allocateLoopbackListenerIdentity(port = 0): Promise<Readonly<{ host: string; port: number }>> {
	return new Promise((resolvePromise, rejectPromise) => {
		const server = createServer();
		server.unref();
		server.once("error", () => {
			rejectPromise(new Error("Replay loopback listener allocation failed."));
		});
		server.listen(port, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close(() => rejectPromise(new Error("Replay listener identity is unavailable.")));
				return;
			}
			server.close((error) => {
				if (error) rejectPromise(new Error("Replay listener allocation release failed."));
				else resolvePromise(Object.freeze({ host: "127.0.0.1", port: address.port }));
			});
		});
	});
}

function snapshotListener(value: Readonly<{ host: string; port: number }>) {
	if (
		value.host !== "127.0.0.1" ||
		!Number.isSafeInteger(value.port) ||
		value.port < 1 ||
		value.port > 65_535
	) {
		throw new Error("Replay listener identity is invalid.");
	}
	return Object.freeze({ host: value.host, port: value.port });
}

function assertArtifactOutsideOwnedPaths(
	artifactRoot: string,
	ownedPaths: ReplayResourceOwnedPaths,
): void {
	for (const path of Object.values(ownedPaths)) {
		if (sameOrWithin(path, artifactRoot) || sameOrWithin(artifactRoot, path)) {
			throw new ReplayResourceBackendError(
				"replay_resource_path_overlap",
				"sandbox_acquisition",
				"Retained artifacts must be outside replay-owned paths.",
			);
		}
	}
}

function sameOrWithin(root: string, candidate: string): boolean {
	const value = relative(root, candidate);
	return value === "" ||
		(!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
}

function validateIdentifier(value: string, label: string): string {
	if (!validIdentifierText(value)) {
		throw new ReplayResourceBackendError(
			"replay_resource_request_invalid",
			"sandbox_acquisition",
			`Replay resource ${label} is invalid.`,
		);
	}
	return value;
}

function validIdentifierText(value: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function hasExactKeys(
	value: Record<string, unknown>,
	expected: readonly string[],
): boolean {
	const keys = Object.keys(value).sort();
	const orderedExpected = [...expected].sort();
	return keys.length === orderedExpected.length &&
		keys.every((key, index) => key === orderedExpected[index]);
}

function ownDataRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("record invalid");
	}
	const descriptors = Object.getOwnPropertyDescriptors(value);
	const result: Record<string, unknown> = Object.create(null);
	for (const key of Reflect.ownKeys(descriptors)) {
		if (typeof key !== "string") throw new Error("record key invalid");
		const descriptor = descriptors[key]!;
		if (!("value" in descriptor) || !descriptor.enumerable) {
			throw new Error("record descriptor invalid");
		}
		result[key] = descriptor.value;
	}
	return result;
}

function ownDataArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error("array invalid");
	const descriptors = Object.getOwnPropertyDescriptors(value);
	const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (!Number.isSafeInteger(length) || length < 0) throw new Error("array length invalid");
	const result: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = descriptors[index];
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			throw new Error("array descriptor invalid");
		}
		result.push(descriptor.value);
	}
	return result;
}

function deepFreeze<T>(value: T): T {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
	for (const nested of Object.values(value)) deepFreeze(nested);
	return Object.freeze(value);
}
