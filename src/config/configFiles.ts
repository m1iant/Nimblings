import { resolveAttachmentRetention } from "./attachmentRetention";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ConfigDiagnostic } from "./configDiagnostic";
import {
	applyScopedCredentials,
	findForbiddenConfigKeys,
	findPlaintextSecrets,
	normalizeEndpointUrl,
	readCredentialsFileSync,
	scopedCredentialsDigest,
	stripForbiddenConfigKeys,
	stripPlaintextSecrets,
	type CredentialsFileReadResult,
	type ScopedCredentials,
} from "./credentialsStore";
import {
	resolveGlobalNimblingsPaths,
	resolveNimblingsHome,
	resolveProjectControlPaths,
} from "./nimblingsPaths";
import {
	assertNimblingsHomeOutsideProject,
	lookupWorkspaceId,
	workspaceIndexFilePath,
} from "./workspaceIndex";

export type ConfigFileInput = {
	projectRoot: string;
	configPath?: string;
	projectLocalConfigPath?: string;
	globalConfigPath?: string;
	credentialsPath?: string;
	nimblingsHome?: string;
	userHome?: string;
};

export type ConfigFileScope = "global" | "project" | "project_local";

export function configFilePaths(input: ConfigFileInput) {
	const global = resolve(
		input.globalConfigPath ??
			resolveGlobalNimblingsPaths({
				nimblingsHome: input.nimblingsHome,
				userHome: input.userHome,
			}).configFile,
	);
	const projectPaths = resolveProjectControlPaths(input.projectRoot);
	const project = resolve(input.configPath ?? projectPaths.projectConfigFile);
	const projectLocal = resolve(
		input.projectLocalConfigPath ??
			(input.configPath
				? join(dirname(project), "project.local.json")
				: projectPaths.projectLocalConfigFile),
	);
	const homeResolution = resolveWorkspaceIndexHome(input, global);
	const credentials = resolve(
		input.credentialsPath ??
			(homeResolution.home
				? join(homeResolution.home, "credentials.json")
				: join(dirname(global), "credentials.json")),
	);
	return {
		global,
		project,
		projectLocal,
		credentials,
		workspaceIndexHome: homeResolution.home,
		homeOverlapError: homeResolution.overlapError,
	};
}

/**
 * Resolves the root directory for workspaces/index.json and credentials.json in lockstep:
 * - Explicit nimblingsHome always wins (and must be outside projectRoot).
 * - Else if globalConfigPath is explicitly overridden, its parent directory MUST be
 *   outside projectRoot — never silently fall back to the caller's real ~/.nimblings.
 * - Otherwise resolveNimblingsHome({ userHome }).
 */
function resolveWorkspaceIndexHome(
	input: ConfigFileInput,
	resolvedGlobalConfigPath: string,
): { home: string | undefined; overlapError?: string } {
	const candidate =
		input.nimblingsHome !== undefined && input.nimblingsHome.trim() !== ""
			? resolveNimblingsHome({
					nimblingsHome: input.nimblingsHome,
					userHome: input.userHome,
				})
			: input.globalConfigPath
				? dirname(resolvedGlobalConfigPath)
				: resolveNimblingsHome({ userHome: input.userHome });
	try {
		assertNimblingsHomeOutsideProject(candidate, input.projectRoot);
		return { home: candidate };
	} catch (error) {
		return {
			home: undefined,
			overlapError:
				error instanceof Error
					? error.message
					: "NIMBLINGS_HOME must not overlap the project directory.",
		};
	}
}

export function isConfigRecord(
	value: unknown,
): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Scope objects merge recursively; arrays and scalar values replace inherited values. */
export function mergeConfigRecords(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const result = { ...base };
	for (const [key, value] of Object.entries(override)) {
		Object.defineProperty(result, key, {
			value:
				isConfigRecord(value) && isConfigRecord(base[key])
					? mergeConfigRecords(base[key], value)
					: structuredClone(value),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return result;
}

/**
 * Checks whether a project config path traverses any symlink between projectRoot
 * (or the immediate parent directory if outside projectRoot) and the target file.
 */
export function hasUnsafeConfigSymlinkAncestor(
	filePath: string,
	projectRoot?: string,
): boolean {
	const resolvedFile = resolve(filePath);
	const parent = dirname(resolvedFile);
	if (projectRoot) {
		const resolvedRoot = resolve(projectRoot);
		const rel = relative(resolvedRoot, parent);
		if (rel && !rel.startsWith("..") && !rel.startsWith(sep)) {
			let current = resolvedRoot;
			for (const segment of rel.split(sep).filter(Boolean)) {
				current = join(current, segment);
				try {
					const stat = lstatSync(current);
					if (stat.isSymbolicLink() || !stat.isDirectory()) return true;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
					return true;
				}
			}
			return false;
		}
	}
	try {
		const stat = lstatSync(parent);
		return stat.isSymbolicLink() || !stat.isDirectory();
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

/**
 * Detects whether two paths alias the same underlying file (identical path,
 * canonical realpath alias, or same (dev, ino) hardlink).
 */
export function filesShareIdentity(pathA: string, pathB: string): boolean {
	const resolvedA = resolve(pathA);
	const resolvedB = resolve(pathB);
	if (resolvedA === resolvedB) return true;

	const canonicalA = canonicalFileLocation(resolvedA);
	const canonicalB = canonicalFileLocation(resolvedB);
	if (canonicalA && canonicalB && canonicalA === canonicalB) return true;

	try {
		const statA = statSync(resolvedA);
		const statB = statSync(resolvedB);
		return statA.dev === statB.dev && statA.ino === statB.ino;
	} catch {
		return false;
	}
}

function canonicalFileLocation(filePath: string): string | undefined {
	try {
		return realpathSync(filePath);
	} catch {
		try {
			return join(realpathSync(dirname(filePath)), basename(filePath));
		} catch {
			return undefined;
		}
	}
}

function scopeLabel(scope: ConfigFileScope): string {
	if (scope === "global") return "Global";
	if (scope === "project_local") return "Project local";
	return "Project";
}

function readConfigTextSafeSync(
	path: string,
	scope: ConfigFileScope,
	projectRoot?: string,
): { kind: "missing" } | { kind: "ok"; text: string } | { kind: "error"; message: string } {
	const label = scopeLabel(scope);
	const forbidSymlink = scope === "project" || scope === "project_local";
	if (forbidSymlink && hasUnsafeConfigSymlinkAncestor(path, projectRoot)) {
		return {
			kind: "error",
			message: `${label} config path must not traverse symlinks.`,
		};
	}

	try {
		const preStat = lstatSync(path);
		if (forbidSymlink && preStat.isSymbolicLink()) {
			return {
				kind: "error",
				message: `${label} config must be a regular file, not a symlink.`,
			};
		}
		if (!preStat.isSymbolicLink() && !preStat.isFile()) {
			return {
				kind: "error",
				message: `${label} config must be a regular file.`,
			};
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { kind: "missing" };
		return {
			kind: "error",
			message: `${label} config could not be read.`,
		};
	}

	let fd: number;
	try {
		fd = openSync(
			path,
			(forbidSymlink
				? constants.O_RDONLY | constants.O_NOFOLLOW
				: constants.O_RDONLY) | (constants.O_NONBLOCK ?? 0),
		);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { kind: "missing" };
		return {
			kind: "error",
			message:
				code === "ELOOP"
					? `${label} config must be a regular file, not a symlink.`
					: `${label} config could not be read.`,
		};
	}

	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) {
			return {
				kind: "error",
				message: `${label} config must be a regular file.`,
			};
		}
		return { kind: "ok", text: readFileSync(fd, "utf8") };
	} catch {
		return {
			kind: "error",
			message: `${label} config could not be read.`,
		};
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Best-effort close.
		}
	}
}

export async function readConfigFile(
	path: string,
	scope: ConfigFileScope,
	projectRoot?: string,
) {
	const diagnostics: ConfigDiagnostic[] = [];
	const label = scopeLabel(scope);
	const raw = readConfigTextSafeSync(path, scope, projectRoot);
	if (raw.kind === "missing") {
		return {
			path,
			exists: false,
			revision: "missing",
			value: {} as Record<string, unknown>,
			diagnostics,
		};
	}
	if (raw.kind === "error") {
		diagnostics.push({
			code: `${scope}_config.unreadable`,
			message: raw.message,
			path,
		});
		return {
			path,
			exists: true,
			revision: "unreadable",
			value: undefined,
			diagnostics,
		};
	}
	const text = raw.text;
	const revision = createHash("sha256").update(text).digest("hex");
	try {
		const value: unknown = JSON.parse(text);
		if (!isConfigRecord(value)) {
			diagnostics.push({
				code: `${scope}_config.root_invalid`,
				message: "Config must be a JSON object.",
				path,
			});
			return { path, exists: true, revision, value: undefined, diagnostics };
		}
		if (value.attachments !== undefined) {
			try {
				if (scope !== "global") throw new Error("Attachment retention is global only.");
				resolveAttachmentRetention(value.attachments);
			} catch (error) {
				diagnostics.push({ code: scope + "_config.attachments_invalid",
					message: (error as Error).message, path: "attachments" });
				delete value.attachments;
			}
		}
		if (scope !== "global" && value.setup !== undefined) {
			diagnostics.push({
				code: `${scope}_config.setup_global_only`,
				message: "Setup state is global only and cannot be overridden by project config.",
				path: "setup",
			});
			delete value.setup;
		}
		if (
			scope !== "global" &&
			isConfigRecord(value.models) &&
			isConfigRecord(value.models.providers)
		) {
			for (const providerId of ["openai", "anthropic"] as const) {
				const providerEntry = value.models.providers[providerId];
				if (isConfigRecord(providerEntry) && providerEntry.local_oauth_enabled === true) {
					diagnostics.push({
						code: `${scope}_config.local_oauth_enabled_global_only`,
						message: `Enabling local OAuth for "${providerId}" is global only and cannot be escalated by project config.`,
						path: `models.providers.${providerId}.local_oauth_enabled`,
					});
					delete providerEntry.local_oauth_enabled;
				}
			}
		}
		const reservedPaths = findForbiddenConfigKeys(value);
		const secretPaths = findPlaintextSecrets(value);
		if (reservedPaths.length > 0 || secretPaths.length > 0) {
			for (const reservedPath of reservedPaths) {
				diagnostics.push({
					code: `${scope}_config.reserved_key_forbidden`,
					message: "Configuration files must not contain reserved object keys.",
					path: reservedPath,
				});
			}
			for (const secretPath of secretPaths) {
				diagnostics.push({
					code: `${scope}_config.plaintext_secret_forbidden`,
					message:
						scope === "global"
							? `Plaintext secrets are forbidden in ~/.nimblings/config.json. Store secrets in ~/.nimblings/credentials.json or use \${ENV_VAR} placeholders.`
							: `Plaintext secrets are forbidden in project configuration files. Store secrets in ~/.nimblings/credentials.json or use \${ENV_VAR} placeholders.`,
					path: secretPath,
				});
			}
			return {
				path,
				exists: true,
				revision,
				value: stripForbiddenConfigKeys(stripPlaintextSecrets(value)),
				diagnostics,
			};
		}
		return { path, exists: true, revision, value, diagnostics };
	} catch {
		diagnostics.push({
			code: `${scope}_config.json_invalid`,
			message: `${label} config JSON is invalid.`,
			path,
		});
		return { path, exists: true, revision, value: undefined, diagnostics };
	}
}

function readRawFileRevisionSync(
	path: string,
	scope: ConfigFileScope,
	projectRoot?: string,
): string {
	const raw = readConfigTextSafeSync(path, scope, projectRoot);
	if (raw.kind === "missing") return "missing";
	if (raw.kind === "error") return "unreadable";
	return createHash("sha256").update(raw.text).digest("hex");
}

function lookupWorkspaceCredentials(
	input: ConfigFileInput,
	workspaceIndexHome: string | undefined,
	credentials: CredentialsFileReadResult,
): {
	workspaceId: string | undefined;
	workspace: ScopedCredentials | undefined;
	diagnostics: ConfigDiagnostic[];
} {
	if (!workspaceIndexHome) {
		return { workspaceId: undefined, workspace: undefined, diagnostics: [] };
	}
	const workspaces = credentials.value?.workspaces;
	const hasWorkspaceCreds =
		workspaces !== undefined && Object.keys(workspaces).length > 0;
	const indexFile = workspaceIndexFilePath(workspaceIndexHome);
	if (!hasWorkspaceCreds && !existsSync(indexFile)) {
		return { workspaceId: undefined, workspace: undefined, diagnostics: [] };
	}
	try {
		const workspaceId = lookupWorkspaceId({
			projectRoot: input.projectRoot,
			nimblingsHome: workspaceIndexHome,
		});
		return {
			workspaceId,
			workspace:
				hasWorkspaceCreds && workspaceId ? workspaces[workspaceId] : undefined,
			diagnostics: [],
		};
	} catch {
		return {
			workspaceId: undefined,
			workspace: undefined,
			diagnostics: [
				{
					code: "workspace_index.unreadable",
					message:
						"Workspace index could not be read to resolve project credentials.",
					path: indexFile,
				},
			],
		};
	}
}

/**
 * Merges hydrated global and project layers while preventing a project-level
 * provider base_url override from silently inheriting a global API key or env auth.
 */
export function mergeHydratedConfigLayers(input: {
	globalValue: Record<string, unknown>;
	projectEffectiveValue: Record<string, unknown>;
	projectMergedFiles: Record<string, unknown>;
	workspaceCredentials?: ScopedCredentials | undefined;
}): Record<string, unknown> {
	const merged = mergeConfigRecords(
		input.globalValue,
		input.projectEffectiveValue,
	);
	// A workspace must never set the deletion policy for other workspaces.
	if (input.globalValue.attachments === undefined) delete merged.attachments;
	else merged.attachments = input.globalValue.attachments;
	// First-run setup state is Global-only and shared across workspaces.
	if (input.globalValue.setup === undefined) delete merged.setup;
	else merged.setup = structuredClone(input.globalValue.setup);
	// Proxy definitions and assignments are Global-only so an untrusted repository
	// cannot redirect model or OAuth traffic through an attacker-controlled proxy.
	const globalModels = isConfigRecord(input.globalValue.models)
		? input.globalValue.models
		: undefined;
	const globalProviders =
		globalModels && isConfigRecord(globalModels.providers)
			? globalModels.providers
			: undefined;
	const mergedModels = isConfigRecord(merged.models) ? merged.models : undefined;
	if (mergedModels) {
		if (globalModels?.proxies === undefined) delete mergedModels.proxies;
		else mergedModels.proxies = structuredClone(globalModels.proxies);
		if (globalModels?.default_proxy_id === undefined) delete mergedModels.default_proxy_id;
		else mergedModels.default_proxy_id = globalModels.default_proxy_id;
		if (isConfigRecord(mergedModels.providers)) {
			for (const [providerId, providerValue] of Object.entries(mergedModels.providers)) {
				if (!isConfigRecord(providerValue)) continue;
				const globalProvider =
					globalProviders && isConfigRecord(globalProviders[providerId])
						? globalProviders[providerId]
						: undefined;
				if (globalProvider?.proxy_id === undefined) delete providerValue.proxy_id;
				else providerValue.proxy_id = globalProvider.proxy_id;
				if (providerId === "openai" || providerId === "anthropic") {
					if (globalProvider?.auth_source === "unavailable") {
						providerValue.auth_source = "unavailable";
						delete providerValue.api_key_env;
					}
					if (globalProvider?.local_oauth_enabled === false) {
						providerValue.local_oauth_enabled = false;
					} else if (
						globalProvider?.local_oauth_enabled !== true &&
						providerValue.local_oauth_enabled === true
					) {
						delete providerValue.local_oauth_enabled;
					}
				}
			}
		}
		const projectModelsRaw = isConfigRecord(input.projectMergedFiles.models)
			? input.projectMergedFiles.models
			: undefined;
		if (
			Array.isArray(projectModelsRaw?.custom_providers) &&
			Array.isArray(mergedModels.custom_providers)
		) {
			const globalCustomProxyById = new Map<string, unknown>();
			if (Array.isArray(globalModels?.custom_providers)) {
				for (const item of globalModels.custom_providers) {
					if (isConfigRecord(item) && typeof item.id === "string" && item.proxy_id !== undefined) {
						globalCustomProxyById.set(item.id.trim(), item.proxy_id);
					}
				}
			}
			for (const item of mergedModels.custom_providers) {
				if (!isConfigRecord(item)) continue;
				const id = typeof item.id === "string" ? item.id.trim() : "";
				const globalProxyId = id ? globalCustomProxyById.get(id) : undefined;
				if (globalProxyId === undefined) delete item.proxy_id;
				else item.proxy_id = globalProxyId;
			}
		}
	}
	const projectModels = isConfigRecord(input.projectMergedFiles.models)
		? input.projectMergedFiles.models
		: undefined;
	const projectProviders =
		projectModels && isConfigRecord(projectModels.providers)
			? projectModels.providers
			: undefined;
	if (!projectProviders) return merged;

	const projectEffectiveModels = isConfigRecord(input.projectEffectiveValue.models)
		? input.projectEffectiveValue.models
		: undefined;
	const projectEffectiveProviders =
		projectEffectiveModels && isConfigRecord(projectEffectiveModels.providers)
			? projectEffectiveModels.providers
			: undefined;

	const mergedProviders =
		mergedModels && isConfigRecord(mergedModels.providers)
			? mergedModels.providers
			: undefined;
	if (!mergedProviders) return merged;

	const builtInDefaultUrls: Record<string, string> = {
		openai: "https://api.openai.com/v1",
		anthropic: "https://api.anthropic.com/v1",
	};
	for (const [providerId, projectProvider] of Object.entries(projectProviders)) {
		if (!isConfigRecord(projectProvider)) continue;
		if (typeof projectProvider.base_url !== "string") continue;
		const defaultUrl = builtInDefaultUrls[providerId] ?? "";
		const projectBaseUrl =
			normalizeEndpointUrl(projectProvider.base_url) || defaultUrl;
		const globalProvider =
			globalProviders && isConfigRecord(globalProviders[providerId])
				? globalProviders[providerId]
				: undefined;
		const globalBaseUrl =
			(globalProvider && typeof globalProvider.base_url === "string"
				? normalizeEndpointUrl(globalProvider.base_url)
				: "") || defaultUrl;
		if (projectBaseUrl === globalBaseUrl) continue;
		// Check whether a target-bound workspace key was ACTUALLY hydrated after verification.
		const effectiveProjectProvider =
			projectEffectiveProviders &&
			isConfigRecord(projectEffectiveProviders[providerId])
				? projectEffectiveProviders[providerId]
				: undefined;
		const hasBoundWorkspaceKey =
			typeof effectiveProjectProvider?.api_key === "string" &&
			effectiveProjectProvider.api_key.trim().length > 0;
		if (isConfigRecord(mergedProviders[providerId])) {
			const target = mergedProviders[providerId] as Record<string, unknown>;
			if (!hasBoundWorkspaceKey) {
				delete target.api_key;
			}
			// A project-level base_url override must never redirect a host env key to a new destination.
			delete target.api_key_env;
			if (!hasBoundWorkspaceKey) {
				target.auth_source = "api_key";
			}
		}
	}
	return merged;
}

export function computeScopeRevisions(input: {
	globalRevision: string;
	projectRevision: string;
	projectLocalRevision: string;
	credentialsUnreadable: boolean;
	globalCredentials: ScopedCredentials | undefined;
	workspaceCredentials: ScopedCredentials | undefined;
}): { global: string; project: string } {
	const globalDigest = scopedCredentialsDigest(input.globalCredentials);
	const workspaceDigest = scopedCredentialsDigest(input.workspaceCredentials);
	const global =
		input.globalRevision === "unreadable" || input.credentialsUnreadable
			? "unreadable"
			: !globalDigest
				? input.globalRevision
				: createHash("sha256")
						.update(`global\n${input.globalRevision}\n${globalDigest}`)
						.digest("hex");
	const project =
		input.projectRevision === "unreadable" ||
		input.projectLocalRevision === "unreadable" ||
		input.credentialsUnreadable
			? "unreadable"
			: input.projectLocalRevision === "missing" && !workspaceDigest
				? input.projectRevision
				: createHash("sha256")
						.update(
							`project\n${input.projectRevision}\n${input.projectLocalRevision}\n${workspaceDigest}`,
						)
						.digest("hex");
	return { global, project };
}

export function diskScopeRevisionsSync(input: ConfigFileInput): {
	global: string;
	project: string;
} {
	const paths = configFilePaths(input);
	const credentials = paths.homeOverlapError
		? {
				path: paths.credentials,
				exists: false,
				revision: "unreadable",
				value: undefined,
				diagnostics: [] as ConfigDiagnostic[],
			}
		: readCredentialsFileSync(paths.credentials);
	const { workspace, diagnostics: indexDiagnostics } =
		lookupWorkspaceCredentials(input, paths.workspaceIndexHome, credentials);
	const aliased =
		filesShareIdentity(paths.project, paths.credentials) ||
		filesShareIdentity(paths.projectLocal, paths.credentials) ||
		filesShareIdentity(paths.global, paths.credentials);
	return computeScopeRevisions({
		globalRevision: readRawFileRevisionSync(paths.global, "global"),
		projectRevision: readRawFileRevisionSync(
			paths.project,
			"project",
			input.projectRoot,
		),
		projectLocalRevision: readRawFileRevisionSync(
			paths.projectLocal,
			"project_local",
			input.projectRoot,
		),
		credentialsUnreadable:
			Boolean(paths.homeOverlapError) ||
			credentials.diagnostics.length > 0 ||
			indexDiagnostics.length > 0 ||
			aliased,
		globalCredentials: credentials.value?.global,
		workspaceCredentials: workspace,
	});
}

export async function readLayeredConfig(input: ConfigFileInput) {
	const paths = configFilePaths(input);
	const aliasDiagnostics: ConfigDiagnostic[] = [];
	if (paths.homeOverlapError) {
		aliasDiagnostics.push({
			code: "global_config.home_overlap_forbidden",
			message: paths.homeOverlapError,
			path: paths.global,
		});
	}
	const projectAliasesCredentials = filesShareIdentity(
		paths.project,
		paths.credentials,
	);
	const projectLocalAliasesCredentials = filesShareIdentity(
		paths.projectLocal,
		paths.credentials,
	);
	const globalAliasesCredentials = filesShareIdentity(
		paths.global,
		paths.credentials,
	);
	if (projectAliasesCredentials) {
		aliasDiagnostics.push({
			code: "project_config.unreadable",
			message: "Project config must not alias the credentials store.",
			path: paths.project,
		});
	}
	if (projectLocalAliasesCredentials) {
		aliasDiagnostics.push({
			code: "project_local_config.unreadable",
			message: "Project local config must not alias the credentials store.",
			path: paths.projectLocal,
		});
	}
	if (globalAliasesCredentials) {
		aliasDiagnostics.push({
			code: "global_config.unreadable",
			message: "Global config must not alias the credentials store.",
			path: paths.global,
		});
	}

	const [global, project, projectLocal] = await Promise.all([
		globalAliasesCredentials
			? Promise.resolve({
					path: paths.global,
					exists: true,
					revision: "unreadable",
					value: undefined,
					diagnostics: [] as ConfigDiagnostic[],
				})
			: readConfigFile(paths.global, "global"),
		projectAliasesCredentials
			? Promise.resolve({
					path: paths.project,
					exists: true,
					revision: "unreadable",
					value: undefined,
					diagnostics: [] as ConfigDiagnostic[],
				})
			: readConfigFile(paths.project, "project", input.projectRoot),
		projectLocalAliasesCredentials
			? Promise.resolve({
					path: paths.projectLocal,
					exists: true,
					revision: "unreadable",
					value: undefined,
					diagnostics: [] as ConfigDiagnostic[],
				})
			: readConfigFile(paths.projectLocal, "project_local", input.projectRoot),
	]);
	const credentials = paths.homeOverlapError
		? {
				path: paths.credentials,
				exists: false,
				revision: "unreadable",
				value: undefined,
				diagnostics: [] as ConfigDiagnostic[],
			}
		: readCredentialsFileSync(paths.credentials);
	const {
		workspaceId,
		workspace: workspaceCredentials,
		diagnostics: indexDiagnostics,
	} = lookupWorkspaceCredentials(input, paths.workspaceIndexHome, credentials);
	const globalCredentials = credentials.value?.global;

	const globalValue = applyScopedCredentials(
		global.value ?? {},
		globalCredentials,
	);
	const projectValue = applyScopedCredentials(
		project.value ?? {},
		workspaceCredentials,
	);
	const projectMergedFiles = mergeConfigRecords(
		project.value ?? {},
		projectLocal.value ?? {},
	);
	const projectEffectiveValue = applyScopedCredentials(
		projectMergedFiles,
		workspaceCredentials,
	);
	const value = mergeHydratedConfigLayers({
		globalValue,
		projectEffectiveValue,
		projectMergedFiles,
		workspaceCredentials,
	});
	const revisions = computeScopeRevisions({
		globalRevision: global.revision,
		projectRevision: project.revision,
		projectLocalRevision: projectLocal.revision,
		credentialsUnreadable:
			credentials.diagnostics.length > 0 ||
			indexDiagnostics.length > 0 ||
			aliasDiagnostics.length > 0,
		globalCredentials,
		workspaceCredentials,
	});

	return {
		global,
		project,
		projectLocal,
		credentials: {
			...credentials,
			workspaceId,
			global: globalCredentials,
			workspace: workspaceCredentials,
		},
		workspaceIndexHome: paths.workspaceIndexHome,
		globalValue,
		projectValue,
		projectMergedFiles,
		projectEffectiveValue,
		value,
		revisions: {
			global: revisions.global,
			project: revisions.project,
			projectFile: project.revision,
			projectLocal: projectLocal.revision,
			credentials: credentials.revision,
		},
		diagnostics: [
			...aliasDiagnostics,
			...global.diagnostics,
			...project.diagnostics,
			...projectLocal.diagnostics,
			...credentials.diagnostics,
			...indexDiagnostics,
		],
	};
}
