import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	MODEL_PROXY_DIRECT,
	SETUP_CONFIG_VERSION,
	configFilePaths,
	hasUnsafeConfigSymlinkAncestor,
	isConfigRecord,
	isSetupState,
	readLayeredConfig,
	resolveEffectiveSetupState,
	resolveLocalOAuthAdmission,
	withCredentialsLock,
	type ConfigFileInput,
	type SetupState,
} from "../../config";
import { SettingsServiceError, type SettingsService } from "../settings/settingsService";
import { discoverLocalAccess } from "./localAccessDiscovery";
import {
	discoverHostProxyCandidates,
	resolveProxyImport,
} from "./proxyEnvironmentDiscovery";
import type {
	SetupMutationResultDTO,
	SetupReadDTO,
	WorkspaceSetupSummaryDTO,
} from "./setupContracts";

export type SetupService = {
	read(): Promise<SetupReadDTO>;
	workspaceSummary(): Promise<WorkspaceSetupSummaryDTO>;
	discover(): Promise<SetupReadDTO>;
	importProxy(input: unknown): Promise<SetupMutationResultDTO>;
	complete(input: unknown): Promise<SetupMutationResultDTO>;
};

function readActiveProxySummary(globalConfig: unknown): {
	mode: "system" | "direct" | "proxy";
	id?: string;
	label?: string;
} {
	if (!isConfigRecord(globalConfig) || !isConfigRecord(globalConfig.models)) {
		return { mode: "system" };
	}
	const defaultProxyId =
		typeof globalConfig.models.default_proxy_id === "string"
			? globalConfig.models.default_proxy_id.trim()
			: "";
	if (!defaultProxyId) return { mode: "system" };
	if (defaultProxyId === MODEL_PROXY_DIRECT) return { mode: "direct", id: MODEL_PROXY_DIRECT, label: "Direct connection" };
	const proxies = Array.isArray(globalConfig.models.proxies)
		? globalConfig.models.proxies
		: [];
	const match = proxies.find(
		(entry) =>
			isConfigRecord(entry) &&
			typeof entry.id === "string" &&
			entry.id.trim() === defaultProxyId,
	);
	const label =
		isConfigRecord(match) && typeof match.label === "string" && match.label.trim()
			? match.label.trim()
			: defaultProxyId;
	return { mode: "proxy", id: defaultProxyId, label };
}

function hasAnyAdmittedProvider(
	localAccess: ReturnType<typeof discoverLocalAccess>,
	effectiveConfig: unknown,
): boolean {
	if (localAccess.some((item) => item.admitted)) return true;
	if (!isConfigRecord(effectiveConfig) || !isConfigRecord(effectiveConfig.models)) {
		return false;
	}
	const models = effectiveConfig.models;
	if (Array.isArray(models.custom_providers)) {
		for (const item of models.custom_providers) {
			if (
				isConfigRecord(item) &&
				typeof item.base_url === "string" &&
				item.base_url.trim().length > 0
			) {
				return true;
			}
		}
	}
	if (isConfigRecord(models.providers)) {
		for (const [id, value] of Object.entries(models.providers)) {
			if (!isConfigRecord(value)) continue;
			if (
				id === "gateway" &&
				typeof value.base_url === "string" &&
				value.base_url.trim().length > 0
			) {
				return true;
			}
			if (
				value.auth_source === "api_key" &&
				typeof value.api_key === "string" &&
				value.api_key.trim().length > 0
			) {
				return true;
			}
		}
	}
	return false;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${randomUUID()}.tmp`;
	const fd = openSync(
		tmp,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
		0o600,
	);
	try {
		writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try {
		renameSync(tmp, filePath);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Best-effort cleanup.
		}
		throw error;
	}
}

function pickUniqueProxyId(existing: unknown, preferred = "host-proxy"): string {
	const taken = new Set<string>();
	if (Array.isArray(existing)) {
		for (const item of existing) {
			if (isConfigRecord(item) && typeof item.id === "string") {
				taken.add(item.id.trim());
			}
		}
	}
	if (!taken.has(preferred)) return preferred;
	let index = 2;
	while (taken.has(`${preferred}-${index}`)) index += 1;
	return `${preferred}-${index}`;
}

export function createSetupService(
	input: ConfigFileInput & {
		settingsService: SettingsService;
		readEnv?: (name: string) => string | undefined;
		codexHome?: string;
		allowHostDiscovery?: boolean;
	},
): SetupService {
	const paths = configFilePaths(input);
	const readEnv = input.readEnv ?? ((name: string) => process.env[name]);
	const allowHostDiscovery = input.allowHostDiscovery !== false;
	const readInput: ConfigFileInput = {
		...input,
		...(input.globalConfigPath ? { globalConfigPath: paths.global } : {}),
		...(input.configPath ? { configPath: paths.project } : {}),
		...(input.projectLocalConfigPath
			? { projectLocalConfigPath: paths.projectLocal }
			: {}),
		...(input.credentialsPath ? { credentialsPath: paths.credentials } : {}),
	};

	async function read(): Promise<SetupReadDTO> {
		const layers = await readLayeredConfig(readInput);
		const setupState = resolveEffectiveSetupState({
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
			hasConfigDiagnostics: layers.diagnostics.length > 0,
		});
		const proxyDiscovery = allowHostDiscovery
			? discoverHostProxyCandidates(readEnv).discovery
			: { candidates: [], no_proxy_detected: false, no_proxy_entries: 0 };
		const localAccess = allowHostDiscovery
			? discoverLocalAccess({
					userHome: input.userHome,
					codexHome: input.codexHome,
					readEnv,
					globalConfig: layers.globalValue,
					effectiveConfig: layers.value,
					globalConfigExists: layers.global.exists,
				})
			: [];
		const activeProxy = readActiveProxySummary(layers.globalValue);
		return {
			status: "ok",
			state: setupState.state,
			needs_setup: allowHostDiscovery ? setupState.needsSetup : false,
			global_config_exists: layers.global.exists,
			has_config_diagnostics: layers.diagnostics.length > 0,
			has_admitted_provider: hasAnyAdmittedProvider(localAccess, layers.value),
			active_proxy_mode: activeProxy.mode,
			...(activeProxy.id ? { active_proxy_id: activeProxy.id } : {}),
			...(activeProxy.label ? { active_proxy_label: activeProxy.label } : {}),
			proxy_discovery: proxyDiscovery,
			local_access: localAccess,
			revisions: {
				global: layers.revisions.global,
				project: layers.revisions.project,
			},
		};
	}

	async function workspaceSummary(): Promise<WorkspaceSetupSummaryDTO> {
		const layers = await readLayeredConfig(readInput);
		const setupState = resolveEffectiveSetupState({
			globalConfig: layers.globalValue,
			effectiveConfig: layers.value,
			globalConfigExists: layers.global.exists,
			hasConfigDiagnostics: layers.diagnostics.length > 0,
		});
		if (!allowHostDiscovery || !setupState.needsSetup) {
			const hasAdmittedOAuth =
				resolveLocalOAuthAdmission({
					providerId: "openai",
					globalConfig: layers.globalValue,
					effectiveConfig: layers.value,
					globalConfigExists: layers.global.exists,
				}).admitted ||
				resolveLocalOAuthAdmission({
					providerId: "anthropic",
					globalConfig: layers.globalValue,
					effectiveConfig: layers.value,
					globalConfigExists: layers.global.exists,
				}).admitted;
			return {
				state: setupState.state,
				needs_setup: false,
				global_config_exists: layers.global.exists,
				has_admitted_provider:
					hasAdmittedOAuth || hasAnyAdmittedProvider([], layers.value),
				detected_proxy_count: 0,
				detected_local_logins: [],
				detected_env_keys: [],
			};
		}
		const dto = await read();
		return {
			state: dto.state,
			needs_setup: dto.needs_setup,
			global_config_exists: dto.global_config_exists,
			has_admitted_provider: dto.has_admitted_provider,
			detected_proxy_count: dto.proxy_discovery.candidates.filter(
				(candidate) => candidate.importable,
			).length,
			detected_local_logins: dto.local_access
				.filter((item) => item.kind === "local_oauth" && item.detected)
				.map((item) => ({
					id: item.id,
					label: item.label,
					status: item.status === "expired" ? "expired" : "ready",
					admitted: item.admitted,
				})),
			detected_env_keys: dto.local_access
				.filter((item) => item.kind === "api_key_env" && item.detected)
				.map((item) => ({
					id: item.id,
					label: item.label,
					admitted: item.admitted,
				})),
		};
	}

	async function importProxy(raw: unknown): Promise<SetupMutationResultDTO> {
		if (!isConfigRecord(raw)) {
			throw new SettingsServiceError(400, "Provide a valid proxy import payload.");
		}
		const revision = typeof raw.revision === "string" ? raw.revision : "";
		const candidateId =
			typeof raw.candidate_id === "string" ? raw.candidate_id.trim() : "";
		const manualUrlRaw = typeof raw.url === "string" ? raw.url.trim() : "";
		const label =
			typeof raw.label === "string" && raw.label.trim()
				? raw.label.trim().slice(0, 64)
				: manualUrlRaw
					? "Global proxy"
					: "Host proxy";
		const setAsGlobalDefault = raw.set_as_global_default !== false;
		if (!revision || (!candidateId && !manualUrlRaw)) {
			throw new SettingsServiceError(
				400,
				"Provide a Global revision and either candidate_id or a manual proxy url.",
			);
		}
		let normalizedUrl = "";
		let username: string | undefined;
		let password: string | undefined;
		if (candidateId) {
			if (!allowHostDiscovery) {
				throw new SettingsServiceError(
					400,
					"Host proxy discovery is disabled in this runtime mode.",
				);
			}
			const resolved = resolveProxyImport(candidateId, readEnv);
			if (!resolved.ok || !resolved.candidate.normalizedUrl) {
				throw new SettingsServiceError(
					400,
					resolved.ok ? "Detected proxy URL cannot be imported." : resolved.message,
				);
			}
			normalizedUrl = resolved.candidate.normalizedUrl;
			username = resolved.candidate.username;
			password = resolved.candidate.password;
		} else {
			let parsed: URL;
			try {
				parsed = new URL(manualUrlRaw);
			} catch {
				throw new SettingsServiceError(
					400,
					"Enter a valid proxy URL such as http://127.0.0.1:7890 or socks5h://127.0.0.1:1080.",
				);
			}
			const scheme = parsed.protocol.toLowerCase();
			if (
				scheme !== "http:" &&
				scheme !== "https:" &&
				scheme !== "socks5:" &&
				scheme !== "socks5h:"
			) {
				throw new SettingsServiceError(
					400,
					"Proxy URL must use http://, https://, socks5://, or socks5h://.",
				);
			}
			if (parsed.username || parsed.password) {
				username = decodeURIComponent(parsed.username) || undefined;
				password = decodeURIComponent(parsed.password) || undefined;
				parsed.username = "";
				parsed.password = "";
			}
			normalizedUrl = parsed.toString().replace(/\/+$/, "");
		}
		const layers = await readLayeredConfig(readInput);
		if (
			layers.global.diagnostics.length > 0 ||
			(layers.global.exists && !layers.global.value)
		) {
			throw new SettingsServiceError(
				400,
				"Global configuration has validation or JSON errors. Repair it before saving a proxy.",
			);
		}
		if (layers.revisions.global !== revision) {
			throw new SettingsServiceError(
				409,
				"Global settings changed on disk. Reload before saving a proxy.",
			);
		}
		const rawProxies = isConfigRecord(layers.globalValue.models)
			? layers.globalValue.models.proxies
			: undefined;
		if (rawProxies !== undefined && !Array.isArray(rawProxies)) {
			throw new SettingsServiceError(
				400,
				"Global models.proxies is invalid. Repair it before saving a proxy.",
			);
		}
		const existingProxies = rawProxies ?? [];
		for (const item of existingProxies) {
			if (
				!isConfigRecord(item) ||
				typeof item.id !== "string" ||
				!item.id.trim() ||
				typeof item.url !== "string" ||
				!item.url.trim()
			) {
				throw new SettingsServiceError(
					400,
					"Global models.proxies contains an invalid entry. Repair it in Settings before adding another proxy.",
				);
			}
		}
		const preserved: Record<string, unknown>[] = [];
		const matchingIds: string[] = [];
		for (const item of existingProxies) {
			if (!isConfigRecord(item) || typeof item.id !== "string") continue;
			const id = item.id.trim();
			const url = typeof item.url === "string" ? item.url.trim() : "";
			if (
				candidateId &&
				url === normalizedUrl &&
				(item.username ?? undefined) === username
			) {
				matchingIds.push(id);
			}
		}
		const matchedId = matchingIds.length === 1 ? matchingIds[0] : undefined;
		for (const item of existingProxies) {
			if (!isConfigRecord(item) || typeof item.id !== "string") continue;
			const id = item.id.trim();
			const url = typeof item.url === "string" ? item.url.trim() : "";
			if (matchedId && id === matchedId) {
				preserved.push({
					id,
					label: typeof item.label === "string" && item.label.trim() ? item.label : label,
					url,
					...(username ? { username } : {}),
					...(password ? { password } : {}),
				});
			} else {
				preserved.push({
					id,
					...(typeof item.label === "string" ? { label: item.label } : {}),
					url,
					...(typeof item.username === "string" ? { username: item.username } : {}),
				});
			}
		}
		const proxyId =
			matchedId ??
			pickUniqueProxyId(existingProxies, candidateId ? "host-proxy" : "manual-proxy");
		if (!matchedId) {
			preserved.push({
				id: proxyId,
				label,
				url: normalizedUrl,
				...(username ? { username } : {}),
				...(password ? { password } : {}),
			});
		}
		const changes: { key: string; value: string }[] = [
			{ key: "models.proxies", value: JSON.stringify(preserved) },
		];
		if (setAsGlobalDefault) {
			changes.push({ key: "models.default_proxy_id", value: proxyId });
		}
		const settings = await input.settingsService.save("global", {
			revision,
			changes,
		});
		const setup = await read();
		return { status: "ok", setup, settings };
	}

	async function complete(raw: unknown): Promise<SetupMutationResultDTO> {
		if (!isConfigRecord(raw)) {
			throw new SettingsServiceError(400, "Provide a valid setup state update.");
		}
		const revision = typeof raw.revision === "string" ? raw.revision : "";
		const projectRevision =
			typeof raw.project_revision === "string" ? raw.project_revision : undefined;
		const stateRaw = raw.state;
		const shouldApply = raw.apply === true;
		if (!revision || !isSetupState(stateRaw)) {
			throw new SettingsServiceError(
				400,
				"Provide a valid Global revision and setup state (completed, skipped, in_progress, or pending).",
			);
		}
		if (shouldApply && !projectRevision) {
			throw new SettingsServiceError(
				400,
				"Provide project_revision when applying setup changes.",
			);
		}
		const state: SetupState = stateRaw;
		if (hasUnsafeConfigSymlinkAncestor(paths.global)) {
			throw new SettingsServiceError(
				400,
				"Global configuration path contains an unsafe symbolic link.",
			);
		}
		if (existsSync(paths.global)) {
			const stat = lstatSync(paths.global);
			if (stat.isSymbolicLink() || !stat.isFile()) {
				throw new SettingsServiceError(
					400,
					"Global configuration file must be a regular file, not a symbolic link or directory.",
				);
			}
		}
		let confirmedGlobalRevision = revision;
		let confirmedProjectRevision = projectRevision;
		await withCredentialsLock(paths.credentials, async () => {
			const layers = await readLayeredConfig(readInput);
			if (
				layers.global.diagnostics.length > 0 ||
				(layers.global.exists && !layers.global.value)
			) {
				throw new SettingsServiceError(
					400,
					"Global configuration has validation or JSON errors. Repair it before saving setup state.",
				);
			}
			if (layers.revisions.global !== revision) {
				throw new SettingsServiceError(
					409,
					"Global settings changed on disk. Reload before updating setup state.",
				);
			}
			if (
				projectRevision !== undefined &&
				layers.revisions.project !== projectRevision
			) {
				throw new SettingsServiceError(
					409,
					"Project settings changed on disk. Reload before applying setup.",
				);
			}
			confirmedProjectRevision = layers.revisions.project;
			const nextGlobal: Record<string, unknown> = structuredClone(
				layers.global.value ?? {},
			);
			nextGlobal.setup = {
				version: SETUP_CONFIG_VERSION,
				state,
			};
			writeJsonAtomic(paths.global, nextGlobal);
			const updated = await readLayeredConfig(readInput);
			confirmedGlobalRevision = updated.revisions.global;
		});
		let settings = await input.settingsService.read();
		let applyError: string | undefined;
		if (shouldApply && settings.runtime?.apply_supported && confirmedProjectRevision) {
			try {
				settings = await input.settingsService.apply({
					revisions: {
						global: confirmedGlobalRevision,
						project: confirmedProjectRevision,
					},
				});
			} catch (err) {
				applyError =
					err instanceof Error
						? err.message
						: "Setup saved, but applying to the running host failed. Click Apply in Settings when ready.";
				settings = await input.settingsService.read();
			}
		}
		const setup = await read();
		return {
			status: "ok",
			setup,
			settings,
			...(applyError ? { apply_error: applyError } : {}),
		};
	}

	return {
		read,
		workspaceSummary,
		discover: read,
		importProxy,
		complete,
	};
}
