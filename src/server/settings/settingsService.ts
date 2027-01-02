import { readAttachmentSweepStatus, resolveAttachmentRetention } from "../../config";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fetchCodexModelCatalog, inspectCodexChatGptAuth, readCodexModelCatalogCache } from "../../codexAccount";
import {
	applyScopedCredentials,
	decodeMcpServersEdit,
	diskScopeRevisionsSync,
	ensureNimblingsGitignore,
	ensureWorkspaceId,
	extractSecretsFromConfig,
	filesShareIdentity,
	findPlaintextSecrets,
	hasUnsafeConfigSymlinkAncestor,
	isScopedCredentialsEmpty,
	mergeHydratedConfigLayers,
	mergeUpdatedScopedCredentials,
	readCredentialsFileSync,
	resolveMcpServers,
	loadProjectConfig,
	type LoadProjectConfigResult,
	configFilePaths,
	isConfigRecord,
	mergeConfigRecords,
	readLayeredConfig,
	scopedCredentialsDigest,
	stageCredentialsTempFile,
	type ConfigFileInput,
	SETTINGS_FIELDS,
	resolveDefaultSkillPaths,
	resolveEffectiveModelProxyForProviderStrict,
	resolveEnvKeyAdmission,
	resolveLocalOAuthAdmission,
	resolveProductModelRuntimeConfig,
	type AuthoredModelRuntimeConfig,
	validateCredentialsStoreRecord,
	withCredentialsLock,
} from "../../config";
import { createModelProxyFetch, describeEffectiveModelProxy } from "../../model";
import {
	catalogCredentialKey as credentialKey,
	catalogStateForOutcome,
	describeProxyForCatalog,
	formatCatalogProxyError as formatStrictProxyError,
	isClaudeLocalAuthReady,
	isCodexLocalAuthReady,
	isTestCatalogEnv as isTestEnv,
	mergeCatalogModelOptions as mergeModelOptions,
	parseRefreshProviderTarget,
	anthropicModelsEndpoint,
} from "./providerCatalogMeta";
import { validateModelAndReasoningEffort } from "./modelSelection";
import {
	ANTHROPIC_MODEL_PRESETS,
	OPENAI_MODEL_PRESETS,
	mergeRemoteModelLimits,
	replaceRemoteProviderModels,
} from "../../core";
import {
	attachCapabilitiesToModelOption,
	fetchLiteLlmCapabilities,
	parseAnthropicModelsResponse,
	toRemoteLimitsEntry,
	type DiscoveredModelCapabilities,
} from "./providerModelDiscovery";
import {
	type ProviderCatalogEntryDTO,
	type ProviderCatalogModelDTO,
	type ProviderCatalogSource,
	type SettingsFieldDTO,
	type SettingsReadDTO,
	type SettingsScope,
	type SettingsRevisions,
	type SettingsSaveDTO,
} from "./settingsContracts";
import {
	computeFieldCredentialStatus,
	decodeCustomProvidersEdit,
	decodeModelAliasesEdit,
	decodeModelProxiesEdit,
	getField,
	resolvedSettingsValues,
	safeFieldValue,
	scopeInfo,
	setField,
	validateApply,
	validateEffective,
	validateField,
	validateSave,
} from "./settingsFieldValues";

export { validateApply, validateSave };


export class SettingsServiceError extends Error {
	constructor(
		readonly statusCode: 400 | 404 | 409,
		message: string,
	) {
		super(message);
	}
}
export type SettingsService = {
	read(): Promise<SettingsReadDTO>;
	save(scope: SettingsScope, input: unknown): Promise<SettingsReadDTO>;
	apply(input: unknown): Promise<SettingsReadDTO>;
	reconnectMcp?(input: unknown): Promise<SettingsReadDTO>;
	refreshProviders?(input?: unknown): Promise<SettingsReadDTO>;
	warmupProviderCatalog?(): Promise<void>;
};

export async function createSettingsService(
	input: ConfigFileInput & {
		userHome?: string;
		readEnv?: (name: string) => string | undefined;
		fetchImpl?: typeof fetch;
		allowNetworkDiscovery?: boolean;
		allowHostDiscovery?: boolean;
		commitRename?: (source: string, target: string) => void;
		activeRevisions?: SettingsRevisions;
		readMcpRuntime?: () => NonNullable<SettingsReadDTO["mcp_runtime"]>;
		reconnectMcpRuntime?: (serverId: string, assertCurrent: () => void) => Promise<void>;
		applyRuntime?: (
			config: LoadProjectConfigResult,
			assertCurrent: () => void,
		) => Promise<void>;
	},
): Promise<SettingsService> {
	const projectRoot = resolve(input.projectRoot);
	const allowNetworkDiscovery = input.allowNetworkDiscovery !== false;
	const allowHostDiscovery =
		input.allowHostDiscovery !== undefined
			? input.allowHostDiscovery
			: allowNetworkDiscovery;
	const paths = configFilePaths(input);
	const readInput: ConfigFileInput = {
		...input,
		...(input.globalConfigPath ? { globalConfigPath: paths.global } : {}),
		...(input.configPath ? { configPath: paths.project } : {}),
		...(input.projectLocalConfigPath
			? { projectLocalConfigPath: paths.projectLocal }
			: {}),
		...(input.credentialsPath ? { credentialsPath: paths.credentials } : {}),
	};
	const initial = await readLayeredConfig(readInput);
	let activeRevisions = input.activeRevisions ?? {
		global: initial.revisions.global,
		project: initial.revisions.project,
	};
	let applying = false;
	const rawReadEnv = input.readEnv ?? ((name: string) => process.env[name]);
	const readEnv = allowHostDiscovery ? rawReadEnv : () => undefined;
	let writeQueue = Promise.resolve();
	type CatalogFetchMode = "normal" | "force" | "cache_only";
	type CatalogRefreshTarget =
		| { mode: "none" }
		| { mode: "all" }
		| { mode: "single"; providerId: string };
	type CatalogFetchOutcome = {
		models: ProviderCatalogModelDTO[];
		source: ProviderCatalogSource;
		lastAttemptAt?: string;
		lastSuccessAt?: string;
		error?: string;
	};
	const providerModelsCache = new Map<
		string,
		{
			cacheKey: string;
			fetchedAt: number;
			lastAttemptAt: string;
			lastSuccessAt?: string;
			source: ProviderCatalogSource;
			models: ProviderCatalogModelDTO[];
			error?: string;
		}
	>();

	// Keep credentials out of the cache. A changed identity also invalidates any
	// in-flight result for the previous endpoint or account.
	const catalogIdentities = new Map<string, string>();
	const catalogGenerations = new Map<string, number>();
	const catalogTtlMs = 5 * 60_000;
	function bumpCatalogGeneration(id: string): number {
		const next = (catalogGenerations.get(id) ?? 0) + 1;
		catalogGenerations.set(id, next);
		return next;
	}
	function forgetCatalog(id: string) {
		bumpCatalogGeneration(id);
		catalogIdentities.delete(id);
		providerModelsCache.delete(id);
		replaceRemoteProviderModels(id, []);
	}
	function catalogFor(id: string, key: string) {
		const previous = catalogIdentities.get(id);
		if (previous !== undefined && previous !== key) forgetCatalog(id);
		catalogIdentities.set(id, key);
		const cached = providerModelsCache.get(id);
		return cached?.cacheKey === key ? cached : undefined;
	}
	function fetchModeFor(
		target: CatalogRefreshTarget,
		id: string,
	): CatalogFetchMode {
		if (!allowNetworkDiscovery) return "cache_only";
		if (target.mode === "all") return "force";
		if (target.mode === "single") {
			return target.providerId === id ? "force" : "cache_only";
		}
		return "normal";
	}

	async function fetchCodexModels(
		globalModelsRaw: unknown,
		mode: CatalogFetchMode = "normal",
	): Promise<CatalogFetchOutcome> {
		if (!allowHostDiscovery || (!input.fetchImpl && isTestEnv())) {
			return { models: [...OPENAI_MODEL_PRESETS], source: "preset" };
		}
		const proxyResult = resolveEffectiveModelProxyForProviderStrict(
			globalModelsRaw,
			"openai",
		);
		if (!proxyResult.ok) {
			return {
				models: [...OPENAI_MODEL_PRESETS],
				source: "preset",
				error: formatStrictProxyError(proxyResult.diagnostics),
			};
		}
		const effectiveProxy = proxyResult.proxy;
		const proxyKey = describeEffectiveModelProxy(effectiveProxy);
		const fetchFn =
			input.fetchImpl ?? createModelProxyFetch(effectiveProxy, { readEnv });
		const codexHome = input.userHome ? join(input.userHome, ".codex") : undefined;
		let cacheKey = `codex_oauth:unavailable|${proxyKey}`;
		try {
			const status = inspectCodexChatGptAuth(codexHome ? { codexHome } : {});
			if (status.status === "ready") {
				cacheKey = `${credentialKey(readFileSync(status.auth_file_path))}|${proxyKey}`;
			}
		} catch {
			// The catalog client handles missing or unreadable login state.
		}
		const cached = catalogFor("openai", cacheKey);
		if (mode === "cache_only") {
			if (cached) {
				return {
					models: cached.models,
					source: cached.source === "live" ? "memory_cache" : cached.source,
					lastAttemptAt: cached.lastAttemptAt,
					lastSuccessAt: cached.lastSuccessAt,
					...(cached.error ? { error: cached.error } : {}),
				};
			}
			return { models: [...OPENAI_MODEL_PRESETS], source: "preset" };
		}
		if (mode !== "force" && cached && Date.now() - cached.fetchedAt < catalogTtlMs) {
			return {
				models: cached.models,
				source: cached.source === "live" ? "memory_cache" : cached.source,
				lastAttemptAt: cached.lastAttemptAt,
				lastSuccessAt: cached.lastSuccessAt,
				...(cached.error ? { error: cached.error } : {}),
			};
		}
		const generation = bumpCatalogGeneration("openai");
		const attemptAt = new Date().toISOString();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 15_000);
		try {
			const live = await fetchCodexModelCatalog({
				...(codexHome ? { codexHome } : {}),
				fetch: fetchFn,
				signal: controller.signal,
			});
			const res = live.ok
				? live
				: readCodexModelCatalogCache(codexHome ? { codexHome } : {});
			if (!res.ok) {
				return {
					models: cached?.models ?? [...OPENAI_MODEL_PRESETS],
					source: cached ? "memory_cache" : "preset",
					lastAttemptAt: attemptAt,
					lastSuccessAt: cached?.lastSuccessAt,
					error: live.ok ? res.message : live.message,
				};
			}
			if (
				catalogIdentities.get("openai") !== cacheKey ||
				catalogGenerations.get("openai") !== generation
			) {
				return { models: [], source: "none" };
			}
			replaceRemoteProviderModels("openai", res.models);
			const remote = res.models.map((m) =>
				attachCapabilitiesToModelOption({ value: m.model_id, label: m.model_id }, m),
			);
			const models = mergeModelOptions(remote, OPENAI_MODEL_PRESETS);
			const source: ProviderCatalogSource = live.ok ? "live" : "local_cache";
			const successAt = live.ok ? attemptAt : cached?.lastSuccessAt;
			providerModelsCache.set("openai", {
				cacheKey,
				fetchedAt: Date.now(),
				lastAttemptAt: attemptAt,
				lastSuccessAt: successAt,
				source,
				models,
				...(!live.ok ? { error: live.message } : {}),
			});
			return {
				models,
				source,
				lastAttemptAt: attemptAt,
				lastSuccessAt: successAt,
				...(!live.ok ? { error: live.message } : {}),
			};
		} catch (error) {
			const local = readCodexModelCatalogCache(codexHome ? { codexHome } : {});
			const errMsg =
				error instanceof Error ? error.message : "Failed to fetch Codex models";
			if (local.ok) {
				if (
					catalogIdentities.get("openai") !== cacheKey ||
					catalogGenerations.get("openai") !== generation
				) {
					return { models: [], source: "none" };
				}
				replaceRemoteProviderModels("openai", local.models);
				const remote = local.models.map((m) =>
					attachCapabilitiesToModelOption({ value: m.model_id, label: m.model_id }, m),
				);
				const models = mergeModelOptions(remote, OPENAI_MODEL_PRESETS);
				providerModelsCache.set("openai", {
					cacheKey,
					fetchedAt: Date.now(),
					lastAttemptAt: attemptAt,
					lastSuccessAt: cached?.lastSuccessAt,
					source: "local_cache",
					models,
					error: errMsg,
				});
				return {
					models,
					source: "local_cache",
					lastAttemptAt: attemptAt,
					lastSuccessAt: cached?.lastSuccessAt,
					error: errMsg,
				};
			}
			return {
				models: cached?.models ?? [...OPENAI_MODEL_PRESETS],
				source: cached ? "memory_cache" : "preset",
				lastAttemptAt: attemptAt,
				lastSuccessAt: cached?.lastSuccessAt,
				error: errMsg,
			};
		} finally {
			clearTimeout(timer);
		}
	}

	async function fetchAnthropicModels(
		config: Record<string, unknown>,
		globalConfig: unknown,
		globalModelsRaw: unknown,
		mode: CatalogFetchMode = "normal",
	): Promise<CatalogFetchOutcome> {
		if (!allowHostDiscovery || (!input.fetchImpl && isTestEnv())) {
			return { models: [...ANTHROPIC_MODEL_PRESETS], source: "preset" };
		}
		const proxyResult = resolveEffectiveModelProxyForProviderStrict(
			globalModelsRaw,
			"anthropic",
		);
		if (!proxyResult.ok) {
			return {
				models: [...ANTHROPIC_MODEL_PRESETS],
				source: "preset",
				error: formatStrictProxyError(proxyResult.diagnostics),
			};
		}
		const effectiveProxy = proxyResult.proxy;
		const proxyKey = describeEffectiveModelProxy(effectiveProxy);
		const fetchFn =
			input.fetchImpl ?? createModelProxyFetch(effectiveProxy, { readEnv });
		const authSource = getField(config, "models.providers.anthropic.auth_source");
		const endpoint = anthropicModelsEndpoint(
			getField(config, "models.providers.anthropic.base_url"),
			readEnv,
		);
		if (!endpoint.ok) {
			forgetCatalog("anthropic");
			return { models: [...ANTHROPIC_MODEL_PRESETS], source: "preset" };
		}
		let headers: Record<string, string> | undefined;
		let cacheKey = "";
		if (authSource === "claude_oauth") {
			if (endpoint.isCustom) {
				forgetCatalog("anthropic");
				return { models: [...ANTHROPIC_MODEL_PRESETS], source: "preset" };
			}
			const credPath = join(input.userHome ?? homedir(), ".claude", ".credentials.json");
			if (existsSync(credPath)) {
				try {
					const parsed = JSON.parse(readFileSync(credPath, "utf8")) as {
						claudeAiOauth?: { accessToken?: string };
					};
					const token = parsed.claudeAiOauth?.accessToken?.trim() ?? "";
					if (token) {
						headers = {
							authorization: `Bearer ${token}`,
							"anthropic-version": "2023-06-01",
							"anthropic-beta": "oauth-2025-04-20",
						};
						cacheKey = `claude_oauth|${credentialKey(token)}`;
					}
				} catch {
					// Invalid Claude OAuth credentials; return presets without falling back.
				}
			}
		} else if (authSource === "api_key") {
			const keyDirect = getField(config, "models.providers.anthropic.api_key");
			const apiKey = typeof keyDirect === "string" ? keyDirect.trim() : "";
			if (apiKey) {
				headers = {
					"x-api-key": apiKey,
					"anthropic-version": "2023-06-01",
				};
				cacheKey = `anthropic_key|${credentialKey(apiKey)}`;
			}
		} else if (authSource === "unavailable") {
			forgetCatalog("anthropic");
			return { models: [], source: "none" };
		} else {
			const keyDirect = getField(config, "models.providers.anthropic.api_key");
			const keyEnv = getField(config, "models.providers.anthropic.api_key_env");
			const envName = typeof keyEnv === "string" ? keyEnv.trim() : "";
			const envAllowed =
				envName !== "" &&
				resolveEnvKeyAdmission({
					providerId: "anthropic",
					apiKeyEnv: envName,
					baseUrl: endpoint.baseUrl,
					globalConfig,
					readEnv,
				}).admitted;
			const apiKey =
				authSource === "api_key_env"
					? (envAllowed ? readEnv(envName)?.trim() : "") || ""
					: (typeof keyDirect === "string" && keyDirect.trim()) ||
						(envAllowed ? readEnv(envName)?.trim() : "") ||
						"";
			if (apiKey) {
				headers = {
					"x-api-key": apiKey,
					"anthropic-version": "2023-06-01",
				};
				cacheKey = `anthropic_key|${credentialKey(apiKey)}`;
			}
		}
		if (!headers) {
			forgetCatalog("anthropic");
			return { models: [...ANTHROPIC_MODEL_PRESETS], source: "preset" };
		}
		cacheKey = `${cacheKey}|${endpoint.baseUrl}|${proxyKey}`;
		const cached = catalogFor("anthropic", cacheKey);
		if (mode === "cache_only") {
			if (cached) {
				return {
					models: cached.models,
					source: cached.source === "live" ? "memory_cache" : cached.source,
					lastAttemptAt: cached.lastAttemptAt,
					lastSuccessAt: cached.lastSuccessAt,
					...(cached.error ? { error: cached.error } : {}),
				};
			}
			return { models: [...ANTHROPIC_MODEL_PRESETS], source: "preset" };
		}
		if (mode !== "force" && cached && Date.now() - cached.fetchedAt < catalogTtlMs) {
			return {
				models: cached.models,
				source: cached.source === "live" ? "memory_cache" : cached.source,
				lastAttemptAt: cached.lastAttemptAt,
				lastSuccessAt: cached.lastSuccessAt,
				...(cached.error ? { error: cached.error } : {}),
			};
		}
		const generation = bumpCatalogGeneration("anthropic");
		const attemptAt = new Date().toISOString();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 15_000);
		try {
			const res = await fetchFn(endpoint.modelsUrl, {
				headers,
				signal: controller.signal,
			});
			if (!res.ok) {
				await res.body?.cancel().catch(() => undefined);
				if (res.status === 407) {
					const authDetail =
						effectiveProxy?.mode === "proxy"
							? `Proxy authentication required (HTTP 407) for ${effectiveProxy.proxy.url}. Check the configured proxy username and password.`
							: "Proxy authentication required (HTTP 407). Check the configured proxy username and password.";
					return {
						models: cached?.models ?? [...ANTHROPIC_MODEL_PRESETS],
						source: cached ? "memory_cache" : "preset",
						lastAttemptAt: attemptAt,
						lastSuccessAt: cached?.lastSuccessAt,
						error: authDetail,
					};
				}
				return {
					models: cached?.models ?? [...ANTHROPIC_MODEL_PRESETS],
					source: cached ? "memory_cache" : "preset",
					lastAttemptAt: attemptAt,
					lastSuccessAt: cached?.lastSuccessAt,
					error: `HTTP ${res.status}`,
				};
			}
			const body = (await res.json()) as unknown;
			const parsed = parseAnthropicModelsResponse(body);
			if (
				catalogIdentities.get("anthropic") !== cacheKey ||
				catalogGenerations.get("anthropic") !== generation
			) {
				return { models: [], source: "none" };
			}
			if (!isConfigRecord(body) || !Array.isArray(body.data)) throw new Error("Invalid model catalog");
			const entries = parsed.capabilities.map(toRemoteLimitsEntry);
			if (body.has_more === true) mergeRemoteModelLimits(entries, "anthropic");
			else replaceRemoteProviderModels("anthropic", entries);
			const models = mergeModelOptions(parsed.models, ANTHROPIC_MODEL_PRESETS);
			providerModelsCache.set("anthropic", {
				cacheKey,
				fetchedAt: Date.now(),
				lastAttemptAt: attemptAt,
				lastSuccessAt: attemptAt,
				source: "live",
				models,
			});
			return {
				models,
				source: "live",
				lastAttemptAt: attemptAt,
				lastSuccessAt: attemptAt,
			};
		} catch (error) {
			return {
				models: cached?.models ?? [...ANTHROPIC_MODEL_PRESETS],
				source: cached ? "memory_cache" : "preset",
				lastAttemptAt: attemptAt,
				lastSuccessAt: cached?.lastSuccessAt,
				error: error instanceof Error ? error.message : "Failed to fetch Anthropic models",
			};
		} finally {
			clearTimeout(timer);
		}
	}

	async function fetchRemoteModels(
		id: string,
		baseUrl: string,
		apiKey: string,
		protocol: "openai_responses" | "anthropic_messages",
		globalModelsRaw: unknown,
		mode: CatalogFetchMode = "normal",
	): Promise<CatalogFetchOutcome> {
		if (!input.fetchImpl && isTestEnv()) {
			return { models: [], source: "none" };
		}
		const proxyResult = resolveEffectiveModelProxyForProviderStrict(
			globalModelsRaw,
			id,
		);
		if (!proxyResult.ok) {
			return {
				models: [],
				source: "none",
				error: formatStrictProxyError(proxyResult.diagnostics),
			};
		}
		const effectiveProxy = proxyResult.proxy;
		const proxyKey = describeEffectiveModelProxy(effectiveProxy);
		const fetchFn =
			input.fetchImpl ?? createModelProxyFetch(effectiveProxy, { readEnv });
		const normalizedUrl = baseUrl.trim().replace(/\/+$/g, "");
		if (!/^https?:\/\//i.test(normalizedUrl) || !apiKey) {
			forgetCatalog(id);
			return {
				models: [],
				source: "none",
				error: !apiKey ? "API key not configured" : "Invalid base URL",
			};
		}
		const cacheKey = `${normalizedUrl}|${credentialKey(apiKey)}|${protocol}|${proxyKey}`;
		const cached = catalogFor(id, cacheKey);
		if (mode === "cache_only") {
			if (cached) {
				return {
					models: cached.models,
					source: cached.source === "live" ? "memory_cache" : cached.source,
					lastAttemptAt: cached.lastAttemptAt,
					lastSuccessAt: cached.lastSuccessAt,
					...(cached.error ? { error: cached.error } : {}),
				};
			}
			return { models: [], source: "none" };
		}
		if (mode !== "force" && cached && Date.now() - cached.fetchedAt < catalogTtlMs) {
			return {
				models: cached.models,
				source: cached.source === "live" ? "memory_cache" : cached.source,
				lastAttemptAt: cached.lastAttemptAt,
				lastSuccessAt: cached.lastSuccessAt,
				...(cached.error ? { error: cached.error } : {}),
			};
		}
		const generation = bumpCatalogGeneration(id);
		const attemptAt = new Date().toISOString();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 20_000);
		try {
			const headers: Record<string, string> =
				protocol === "anthropic_messages"
					? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
					: { authorization: `Bearer ${apiKey}` };
			const [res, liteLlmCaps] = await Promise.all([
				fetchFn(`${normalizedUrl}/models`, {
					headers,
					signal: controller.signal,
				}),
				input.fetchImpl
					? Promise.resolve(new Map<string, DiscoveredModelCapabilities>())
					: fetchLiteLlmCapabilities({
							baseUrl: normalizedUrl,
							headers,
							signal: controller.signal,
							fetch: fetchFn,
						}),
			]);
			if (!res.ok) {
				await res.body?.cancel().catch(() => undefined);
				if (res.status === 407) {
					const authDetail =
						effectiveProxy?.mode === "proxy"
							? `Proxy authentication required (HTTP 407) for ${effectiveProxy.proxy.url}. Check the configured proxy username and password.`
							: "Proxy authentication required (HTTP 407). Check the configured proxy username and password.";
					return {
						models: cached?.models ?? [],
						source: cached ? "memory_cache" : "none",
						lastAttemptAt: attemptAt,
						lastSuccessAt: cached?.lastSuccessAt,
						error: authDetail,
					};
				}
				const err = `HTTP ${res.status}`;
				return {
					models: cached?.models ?? [],
					source: cached ? "memory_cache" : "none",
					lastAttemptAt: attemptAt,
					lastSuccessAt: cached?.lastSuccessAt,
					error: err,
				};
			}
			const body = (await res.json()) as {
				data?: {
					id?: unknown;
					max_input_tokens?: unknown;
					max_output_tokens?: unknown;
					context_window?: unknown;
				}[];
			};
			const mergedCaps = new Map<string, DiscoveredModelCapabilities>();
			for (const [mid, cap] of liteLlmCaps) mergedCaps.set(mid, { ...cap });
			for (const item of body.data ?? []) {
				const mid = typeof item?.id === "string" ? item.id.trim() : "";
				if (!mid) continue;
				const rawCtx =
					typeof item.max_input_tokens === "number" && Number.isFinite(item.max_input_tokens) && item.max_input_tokens >= 1024
						? Math.floor(item.max_input_tokens)
						: typeof item.context_window === "number" && Number.isFinite(item.context_window) && item.context_window >= 1024
							? Math.floor(item.context_window)
							: undefined;
				const rawOut =
					typeof item.max_output_tokens === "number" && Number.isFinite(item.max_output_tokens) && item.max_output_tokens >= 1
						? Math.floor(item.max_output_tokens)
						: undefined;
				const existing = mergedCaps.get(mid) ?? { model_id: mid };
				if (rawCtx !== undefined && existing.context_window === undefined) existing.context_window = rawCtx;
				if (rawOut !== undefined && existing.max_output_tokens === undefined) existing.max_output_tokens = rawOut;
				if (existing.context_window !== undefined || existing.max_output_tokens !== undefined || existing.supported_reasoning_efforts !== undefined || existing.default_reasoning_effort !== undefined || existing.supports_reasoning_effort !== undefined || existing.image_input !== undefined) {
					if (existing.max_output_tokens === undefined) existing.max_output_tokens = 1_048_576;
					mergedCaps.set(mid, existing);
				}
			}
			const ids = Array.from(
				new Set(
					(body.data ?? [])
						.map((item) => (typeof item?.id === "string" ? item.id.trim() : ""))
						.filter(Boolean),
				),
			).sort();
			if (!Array.isArray(body.data)) throw new Error("Invalid model catalog");
			if (
				catalogIdentities.get(id) !== cacheKey ||
				catalogGenerations.get(id) !== generation
			) {
				return { models: [], source: "none" };
			}
			const entries = ids.map((mid) => toRemoteLimitsEntry(mergedCaps.get(mid) ?? { model_id: mid }));
			if ("has_more" in body && body.has_more === true) mergeRemoteModelLimits(entries, id);
			else replaceRemoteProviderModels(id, entries);
			const models = ids.map((mid) =>
				attachCapabilitiesToModelOption({ value: mid, label: mid }, mergedCaps.get(mid)),
			);
			providerModelsCache.set(id, {
				cacheKey,
				fetchedAt: Date.now(),
				lastAttemptAt: attemptAt,
				lastSuccessAt: attemptAt,
				source: "live",
				models,
			});
			return {
				models,
				source: "live",
				lastAttemptAt: attemptAt,
				lastSuccessAt: attemptAt,
			};
		} catch (error) {
			const err = error instanceof Error ? error.message : "Failed to fetch /models";
			return {
				models: cached?.models ?? [],
				source: cached ? "memory_cache" : "none",
				lastAttemptAt: attemptAt,
				lastSuccessAt: cached?.lastSuccessAt,
				error: err,
			};
		} finally {
			clearTimeout(timer);
		}
	}

	function providerStatus(config: Record<string, unknown>, provider: string) {
		const prefix = `models.providers.${provider}`;
		const authSource = getField(config, `${prefix}.auth_source`);
		if ((authSource === "codex_chatgpt" || authSource === "claude_oauth") &&
			getField(config, `${prefix}.local_oauth_enabled`) === false) return "not_set" as const;
		if (authSource === "codex_chatgpt") return "codex_login" as const;
		if (authSource === "claude_oauth") return "claude_oauth" as const;
		const key = getField(config, `${prefix}.api_key`);
		const env = getField(config, `${prefix}.api_key_env`);
		if (authSource === "api_key") {
			return typeof key === "string" && key.trim()
				? ("configured" as const)
				: ("not_set" as const);
		}
		return (typeof key === "string" && key.trim()) ||
			(typeof env === "string" && env.trim() && readEnv(env.trim())?.trim())
			? ("configured" as const)
			: ("not_set" as const);
	}

	async function buildProviderCatalog(
		config: Record<string, unknown>,
		globalModelsRaw: unknown,
		globalConfig: unknown,
		globalConfigExists: boolean,
		refreshTarget: CatalogRefreshTarget = { mode: "none" },
	): Promise<Record<string, ProviderCatalogEntryDTO>> {
		const catalog: Record<string, ProviderCatalogEntryDTO> = {};
		const customRaw = getField(config, "models.custom_providers");
		const gwBaseUrl = getField(config, "models.providers.gateway.base_url");
		const configured = new Set(["openai", "anthropic"]);
		if (typeof gwBaseUrl === "string" && gwBaseUrl.trim()) configured.add("gateway");
		if (Array.isArray(customRaw)) {
			for (const item of customRaw) {
				if (isConfigRecord(item) && typeof item.id === "string" && typeof item.base_url === "string" && item.base_url.trim()) {
					configured.add(item.id.trim());
				}
			}
		}
		for (const id of catalogIdentities.keys()) {
			if (!configured.has(id)) forgetCatalog(id);
		}
		const codexAdmitted = resolveLocalOAuthAdmission({
			providerId: "openai",
			globalConfig,
			effectiveConfig: config,
			globalConfigExists,
		}).admitted;
		const claudeAdmitted = resolveLocalOAuthAdmission({
			providerId: "anthropic",
			globalConfig,
			effectiveConfig: config,
			globalConfigExists,
		}).admitted;

		const openaiAuthSource = getField(config, "models.providers.openai.auth_source");
		const openaiIsLocalOAuth =
			openaiAuthSource === "codex_chatgpt" || openaiAuthSource === undefined;
		const anthropicAuthSource = getField(config, "models.providers.anthropic.auth_source");
		const readAuthorizedEnv = (
			providerId: string,
			envName: unknown,
			baseUrl: unknown,
		): string => {
			if (!allowHostDiscovery) return "";
			const trimmed = typeof envName === "string" ? envName.trim() : "";
			if (!trimmed) return "";
			const admission = resolveEnvKeyAdmission({
				providerId,
				apiKeyEnv: trimmed,
				baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
				globalConfig,
				readEnv,
			});
			if (!admission.admitted) return "";
			return readEnv(trimmed)?.trim() ?? "";
		};
		const anthropicKeyDirect = getField(config, "models.providers.anthropic.api_key");
		const anthropicKeyEnv = getField(config, "models.providers.anthropic.api_key_env");
		const anthropicBaseUrl = getField(config, "models.providers.anthropic.base_url");
		const anthropicHasApiKey =
			anthropicAuthSource !== "unavailable" &&
			((anthropicAuthSource !== "api_key_env" &&
				typeof anthropicKeyDirect === "string" &&
				anthropicKeyDirect.trim().length > 0) ||
				(anthropicAuthSource !== "api_key" &&
					readAuthorizedEnv("anthropic", anthropicKeyEnv, anthropicBaseUrl).length > 0));
		const anthropicIsLocalOAuth =
			anthropicAuthSource === "claude_oauth" ||
			(anthropicAuthSource === undefined && !anthropicHasApiKey);

		const providerStatus = (provider: "openai" | "anthropic") => {
			const prefix = `models.providers.${provider}`;
			const authSource = getField(config, `${prefix}.auth_source`);
			if (authSource === "unavailable") {
				return "not_set" as const;
			}
			if (provider === "openai" && (authSource === "codex_chatgpt" || authSource === undefined)) {
				if (!codexAdmitted) return "not_set" as const;
				if (!allowHostDiscovery) return "not_set" as const;
				return isCodexLocalAuthReady(input.userHome) || isTestEnv()
					? ("codex_login" as const)
					: ("not_set" as const);
			}
			if (provider === "anthropic" && authSource === "claude_oauth") {
				if (!claudeAdmitted) return "not_set" as const;
				if (!allowHostDiscovery) return "not_set" as const;
				return isClaudeLocalAuthReady(input.userHome) || isTestEnv()
					? ("claude_oauth" as const)
					: ("not_set" as const);
			}
			const key = getField(config, `${prefix}.api_key`);
			const env = getField(config, `${prefix}.api_key_env`);
			const baseUrl = getField(config, `${prefix}.base_url`);
			if (authSource === "api_key") {
				return typeof key === "string" && key.trim()
					? ("configured" as const)
					: ("not_set" as const);
			}
			if (authSource === "api_key_env") {
				return readAuthorizedEnv(provider, env, baseUrl)
					? ("configured" as const)
					: ("not_set" as const);
			}
			return (typeof key === "string" && key.trim()) ||
				readAuthorizedEnv(provider, env, baseUrl)
				? ("configured" as const)
				: ("not_set" as const);
		};

		const openaiStatus = providerStatus("openai");
		const anthropicStatus = providerStatus("anthropic");
		const openaiAdmitted =
			openaiAuthSource === "unavailable"
				? false
				: openaiIsLocalOAuth
					? codexAdmitted
					: openaiStatus === "configured";
		const anthropicAdmitted =
			anthropicAuthSource === "unavailable"
				? false
				: anthropicIsLocalOAuth
					? claudeAdmitted
					: anthropicStatus === "configured";

		if (!openaiIsLocalOAuth || !codexAdmitted) forgetCatalog("openai");
		if (anthropicAuthSource === "unavailable" || (anthropicIsLocalOAuth && !claudeAdmitted)) {
			forgetCatalog("anthropic");
		}

		const builtins = Promise.all([
			openaiAuthSource === "unavailable"
				? Promise.resolve<CatalogFetchOutcome>({
						models: [],
						source: "none",
					})
				: openaiIsLocalOAuth
					? codexAdmitted
						? fetchCodexModels(
								globalModelsRaw,
								allowNetworkDiscovery
									? fetchModeFor(refreshTarget, "openai")
									: "cache_only",
							)
						: Promise.resolve<CatalogFetchOutcome>({
								models: [],
								source: "none",
							})
					: Promise.resolve<CatalogFetchOutcome>({
							models: [...OPENAI_MODEL_PRESETS],
							source: "preset",
						}),
			anthropicAuthSource === "unavailable" || (anthropicIsLocalOAuth && !claudeAdmitted)
				? Promise.resolve<CatalogFetchOutcome>({
						models: [],
						source: "none",
					})
				: fetchAnthropicModels(
						config,
						globalConfig,
						globalModelsRaw,
						allowNetworkDiscovery
							? fetchModeFor(refreshTarget, "anthropic")
							: "cache_only",
					),
		]);
		const gateway = async () => {
			if (typeof gwBaseUrl === "string" && gwBaseUrl.trim()) {
				const gwAuthSource = getField(config, "models.providers.gateway.auth_source");
				const keyDirect = getField(config, "models.providers.gateway.api_key");
				const keyEnv = getField(config, "models.providers.gateway.api_key_env");
				const apiKey =
					gwAuthSource === "api_key"
						? typeof keyDirect === "string"
							? keyDirect.trim()
							: ""
						: gwAuthSource === "api_key_env"
							? readAuthorizedEnv("gateway", keyEnv, gwBaseUrl)
							: (typeof keyDirect === "string" && keyDirect.trim()) ||
								readAuthorizedEnv("gateway", keyEnv, gwBaseUrl);
				if (!apiKey) forgetCatalog("gateway");
				const fetched: CatalogFetchOutcome = apiKey
					? await fetchRemoteModels(
							"gateway",
							gwBaseUrl,
							apiKey,
							"openai_responses",
							globalModelsRaw,
							fetchModeFor(refreshTarget, "gateway"),
						)
					: { models: [], source: "none" };
				const proxyMeta = describeProxyForCatalog(globalModelsRaw, "gateway");
				const admitted = Boolean(apiKey);
				catalog.gateway = {
					id: "gateway",
					label: "Custom Gateway",
					kind: "builtin",
					protocol: "openai_responses",
					auth_status: apiKey ? "configured" : "not_set",
					base_url: gwBaseUrl.trim(),
					models: fetched.models,
					...(fetched.error ? { error: fetched.error } : {}),
					admitted,
					catalog_source: fetched.source,
					catalog_state: catalogStateForOutcome({
						admitted,
						hasModels: fetched.models.length > 0,
						source: fetched.source,
						error: fetched.error,
					}),
					...(fetched.lastAttemptAt ? { last_attempt_at: fetched.lastAttemptAt } : {}),
					...(fetched.lastSuccessAt ? { last_success_at: fetched.lastSuccessAt } : {}),
					...proxyMeta,
				};
			}
		};
		const custom = async () => {
			if (Array.isArray(customRaw)) {
				await Promise.all(
					customRaw.map(async (item) => {
						if (!isConfigRecord(item) || typeof item.id !== "string" || !item.id.trim()) return;
						const id = item.id.trim();
						const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : id;
						const protocol =
							item.protocol === "anthropic_messages" ? "anthropic_messages" : "openai_responses";
						const baseUrl = typeof item.base_url === "string" ? item.base_url.trim() : "";
						const authSource =
							item.auth_source === "api_key"
								? "api_key"
								: item.auth_source === "api_key_env"
									? "api_key_env"
									: undefined;
						const keyDirect = typeof item.api_key === "string" ? item.api_key.trim() : "";
						const keyEnv = typeof item.api_key_env === "string" ? item.api_key_env.trim() : "";
						const apiKey =
							authSource === "api_key"
								? keyDirect
								: authSource === "api_key_env"
									? readAuthorizedEnv(id, keyEnv, baseUrl)
									: keyDirect || readAuthorizedEnv(id, keyEnv, baseUrl);
						if (!baseUrl || !apiKey) forgetCatalog(id);
						const fetched: CatalogFetchOutcome =
							baseUrl && apiKey
								? await fetchRemoteModels(
										id,
										baseUrl,
										apiKey,
										protocol,
										globalModelsRaw,
										fetchModeFor(refreshTarget, id),
									)
								: { models: [], source: "none" };
						const proxyMeta = describeProxyForCatalog(globalModelsRaw, id);
						const admitted = Boolean(baseUrl && apiKey);
						catalog[id] = {
							id,
							label,
							kind: "custom",
							protocol,
							auth_status: apiKey ? "configured" : "not_set",
							...(baseUrl ? { base_url: baseUrl } : {}),
							models: fetched.models,
							...(fetched.error ? { error: fetched.error } : {}),
							admitted,
							catalog_source: fetched.source,
							catalog_state: catalogStateForOutcome({
								admitted,
								hasModels: fetched.models.length > 0,
								source: fetched.source,
								error: fetched.error,
							}),
							...(fetched.lastAttemptAt ? { last_attempt_at: fetched.lastAttemptAt } : {}),
							...(fetched.lastSuccessAt ? { last_success_at: fetched.lastSuccessAt } : {}),
							...proxyMeta,
						};
					}),
				);
			}
		};
		const [[openaiFetched, anthropicFetched]] = await Promise.all([builtins, gateway(), custom()]);
		const openaiProxyMeta = describeProxyForCatalog(globalModelsRaw, "openai");
		catalog.openai = {
			id: "openai",
			label: "OpenAI",
			kind: "builtin",
			protocol: "openai_responses",
			auth_status: openaiStatus,
			models: openaiFetched.models,
			...(openaiFetched.error ? { error: openaiFetched.error } : {}),
			admitted: openaiAdmitted,
			catalog_source: openaiFetched.source,
			catalog_state: catalogStateForOutcome({
				admitted: openaiAdmitted,
				hasModels: openaiFetched.models.length > 0,
				source: openaiFetched.source,
				error: openaiFetched.error,
			}),
			...(openaiFetched.lastAttemptAt ? { last_attempt_at: openaiFetched.lastAttemptAt } : {}),
			...(openaiFetched.lastSuccessAt ? { last_success_at: openaiFetched.lastSuccessAt } : {}),
			...openaiProxyMeta,
		};
		const anthropicProxyMeta = describeProxyForCatalog(globalModelsRaw, "anthropic");
		catalog.anthropic = {
			id: "anthropic",
			label: "Anthropic",
			kind: "builtin",
			protocol: "anthropic_messages",
			auth_status: anthropicStatus,
			models: anthropicFetched.models,
			...(anthropicFetched.error ? { error: anthropicFetched.error } : {}),
			admitted: anthropicAdmitted,
			catalog_source: anthropicFetched.source,
			catalog_state: catalogStateForOutcome({
				admitted: anthropicAdmitted,
				hasModels: anthropicFetched.models.length > 0,
				source: anthropicFetched.source,
				error: anthropicFetched.error,
			}),
			...(anthropicFetched.lastAttemptAt ? { last_attempt_at: anthropicFetched.lastAttemptAt } : {}),
			...(anthropicFetched.lastSuccessAt ? { last_success_at: anthropicFetched.lastSuccessAt } : {}),
			...anthropicProxyMeta,
		};
		return catalog;
	}

	async function read(
		refreshTarget: CatalogRefreshTarget = { mode: "none" },
	): Promise<SettingsReadDTO> {
		const layers = await readLayeredConfig(readInput);
		const effective = resolvedSettingsValues(layers.value);
		const globalEffective = resolvedSettingsValues(layers.globalValue);
		const attachmentRetention = resolveAttachmentRetention(layers.globalValue.attachments);
		const sweep = paths.workspaceIndexHome ? await readAttachmentSweepStatus(paths.workspaceIndexHome) : undefined;
		const defaults = resolvedSettingsValues({});
		const providerCatalog = await buildProviderCatalog(
			effective,
			layers.globalValue.models,
			layers.globalValue,
			layers.global.exists,
			refreshTarget,
		);
		const runtime = resolveProductModelRuntimeConfig(layers.value.models as AuthoredModelRuntimeConfig | undefined);
		const modelNotices: string[] = [];
		if (runtime.ok) {
			const cfg = runtime.config;
			const selected = new Set([cfg.defaultProviderId, ...Object.values(cfg.selections).map(s => s.providerId)]);
			if (cfg.teammateDefault) selected.add(cfg.teammateDefault.providerId);
			for (const id of selected) {
				const provider = cfg.providers[id];
				if (provider?.unavailableReason) modelNotices.push(provider.unavailableReason);
				else if (provider?.authSource === "api_key" && !provider.apiKey)
					modelNotices.push(`No API key is saved for ${id}. Configure a key or select another provider.`);
			}
		}
		const dynamicProviderOptions = [
			{ value: "openai", label: "OpenAI" },
			{ value: "anthropic", label: "Anthropic" },
			...Object.values(providerCatalog)
				.filter((entry) => entry.kind === "custom")
				.map((entry) => ({ value: entry.id, label: entry.label })),
			...(providerCatalog.gateway ? [{ value: "gateway", label: "Custom Gateway" }] : []),
		];
		const allCustomModels = Object.values(providerCatalog)
			.filter((entry) => entry.kind === "custom" || entry.id === "gateway")
			.flatMap((entry) => entry.models);
		const mergeOptions = (
			base: { value: string; label: string }[] | undefined,
		) => {
			if (!allCustomModels.length) return base;
			const seen = new Set<string>();
			const merged: { value: string; label: string }[] = [];
			for (const opt of [...allCustomModels, ...(base ?? [])]) {
				if (seen.has(opt.value)) continue;
				seen.add(opt.value);
				merged.push(opt);
			}
			return merged;
		};
		const fields = SETTINGS_FIELDS.map((field): SettingsFieldDTO => {
			const globalValue = safeFieldValue(
				field,
				getField(layers.globalValue, field.key),
			);
			const projectValue = safeFieldValue(
				field,
				getField(layers.projectValue, field.key),
			);
			const projectLocalRaw = getField(layers.projectLocal.value, field.key);
			const projectLocalOverride = projectLocalRaw !== undefined;
			const projectLocalValue = safeFieldValue(field, projectLocalRaw);
			const effectiveValue = safeFieldValue(
				field,
				getField(effective, field.key),
			);
			const withoutGlobal = structuredClone(layers.globalValue);
			setField(withoutGlobal, field.key, undefined);
			const withoutProject = structuredClone(layers.projectValue);
			setField(withoutProject, field.key, undefined);
			const withoutProjectExtracted = extractSecretsFromConfig(withoutProject);
			const withoutProjectMergedFiles = mergeConfigRecords(
				withoutProjectExtracted.cleanConfig,
				layers.projectLocal.value ?? {},
			);
			const withoutProjectEffective = applyScopedCredentials(
				withoutProjectMergedFiles,
				withoutProjectExtracted.credentials,
			);
			const projectInheritedConfig = mergeHydratedConfigLayers({
				globalValue: layers.globalValue,
				projectEffectiveValue: withoutProjectEffective,
				projectMergedFiles: withoutProjectMergedFiles,
				workspaceCredentials: withoutProjectExtracted.credentials,
			});
			const result: SettingsFieldDTO = {
				...field,
				...(field.key.endsWith("provider_id")
					? { options: dynamicProviderOptions }
					: allCustomModels.length &&
							(field.key === "models.providers.gateway.model_id" ||
								field.key === "models.default_model_id" ||
								field.key === "models.captain_graph_generator.model_id" ||
								field.key === "models.teammate_default.model_id" ||
								field.key === "models.flow_runtime.model_id" ||
								field.key === "models.nimbling_agent.model_id")
						? { options: mergeOptions(field.options) }
						: {}),
				source: projectLocalOverride
					? "project_local"
					: getField(layers.projectValue, field.key) !== undefined
						? "project"
						: getField(layers.globalValue, field.key) !== undefined
							? "global"
							: "default",
				default_value: safeFieldValue(field, getField(defaults, field.key)),
				global_effective_value:
					safeFieldValue(field, getField(globalEffective, field.key)) ?? null,
				global_inherited_value:
					safeFieldValue(
						field,
						getField(resolvedSettingsValues(withoutGlobal), field.key),
					) ?? null,
				project_inherited_value:
					safeFieldValue(
						field,
						getField(resolvedSettingsValues(projectInheritedConfig), field.key),
					) ?? null,
				...(globalValue === undefined ? {} : { global_value: globalValue }),
				...(projectValue === undefined ? {} : { project_value: projectValue }),
				...(projectLocalOverride
					? {
							project_local_override: true,
							...(projectLocalValue === undefined
								? {}
								: { project_local_value: projectLocalValue }),
						}
					: {}),
				effective_value: effectiveValue ?? null,
			};
			if (field.type === "secret") {
				result.global_secret_set =
					typeof getField(layers.globalValue, field.key) === "string";
				result.project_secret_set =
					typeof getField(layers.projectValue, field.key) === "string";
			}
			if (field.key.endsWith("api_key_env") || field.type === "secret") {
				const provider = field.key.split(".")[2];
				const status = (config: Record<string, unknown>) =>
					computeFieldCredentialStatus({
						config,
						provider,
						globalConfig: layers.globalValue,
						globalConfigExists: layers.global.exists,
						allowHostDiscovery,
						readEnv,
					});
				result.global_credential_status = status(globalEffective);
				result.credential_status = status(effective);
				result.project_inherited_credential_status = status(
					resolvedSettingsValues(projectInheritedConfig),
				);
			}
			return result;
		});
		return {
			status: "ok",
			attachment_retention: attachmentRetention,
			...(sweep ? { attachment_sweep: sweep } : {}),
			skill_paths: resolveDefaultSkillPaths({
				projectRoot,
				userHome: input.userHome,
				nimblingsHome: input.nimblingsHome,
			}),
			scopes: {
				global: scopeInfo({
					path: layers.global.path,
					exists: layers.global.exists,
					revision: layers.revisions.global,
				}),
				project: scopeInfo({
					path: layers.project.path,
					exists: layers.project.exists,
					revision: layers.revisions.project,
				}),
			},
			fields,
			provider_catalog: providerCatalog,
			...(input.readMcpRuntime ? {mcp_runtime: input.readMcpRuntime()} : {}),
			restart_required:
				activeRevisions.global !== layers.revisions.global ||
				activeRevisions.project !== layers.revisions.project,
			runtime: {
				state: applying
					? "applying"
					: activeRevisions.global === layers.revisions.global &&
							activeRevisions.project === layers.revisions.project
						? "applied"
						: "pending",
				active_revisions: { ...activeRevisions },
				apply_supported: !!input.applyRuntime,
			},
			notices: [
				...modelNotices,
				...layers.diagnostics.map((d) => d.message),
				...resolveMcpServers(layers.value.mcp, projectRoot).diagnostics.map((d) => d.message),
				...(input.applyRuntime
					? []
					: ["Saved settings apply after restarting the Nimblings host."]),
			],
		};
	}
	function stageConfigTempFile(
		targetPath: string,
		cleanConfig: Record<string, unknown>,
		mode: number,
	): string {
		const parent = dirname(targetPath);
		mkdirSync(parent, { recursive: true });
		const parentStat = lstatSync(parent);
		if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
			throw new Error(`Unsafe config parent directory: ${parent}`);
		}
		try {
			const existing = lstatSync(targetPath);
			if (existing.isSymbolicLink() || !existing.isFile()) {
				throw new Error(`Refusing to overwrite non-regular config file: ${targetPath}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const temporary = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
		let fd: number | undefined;
		try {
			fd = openSync(
				temporary,
				constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
				mode,
			);
			writeFileSync(fd, `${JSON.stringify(cleanConfig, null, 2)}\n`, "utf8");
			fchmodSync(fd, mode);
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			return temporary;
		} catch (error) {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// Best-effort close.
				}
			}
			try {
				unlinkSync(temporary);
			} catch {
				// Best-effort cleanup.
			}
			throw error;
		}
	}

	function restoreConfigSnapshot(
		targetPath: string,
		previous: { exists: boolean; content?: Buffer; mode: number },
	): void {
		if (!previous.exists) {
			try {
				unlinkSync(targetPath);
			} catch {
				// Best-effort rollback.
			}
			return;
		}
		if (previous.content === undefined) return;
		const rollbackTmp = `${targetPath}.${process.pid}.${randomUUID()}.rollback.tmp`;
		let fd: number | undefined;
		try {
			fd = openSync(
				rollbackTmp,
				constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
				previous.mode,
			);
			writeFileSync(fd, previous.content);
			fchmodSync(fd, previous.mode);
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			renameSync(rollbackTmp, targetPath);
		} catch {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// Best-effort close.
				}
			}
			try {
				unlinkSync(rollbackTmp);
			} catch {
				// Best-effort cleanup.
			}
		}
	}

	async function save(
		scope: SettingsScope,
		raw: unknown,
	): Promise<SettingsReadDTO> {
		const request = validateSave(raw);
		const workspaceIndexHome = paths.workspaceIndexHome;
		if (paths.homeOverlapError || !workspaceIndexHome) {
			throw new SettingsServiceError(
				400,
				paths.homeOverlapError ??
					"Global configuration home must not overlap the project directory.",
			);
		}
		const layers = await readLayeredConfig(readInput);
		if (
			filesShareIdentity(paths.global, paths.project) ||
			filesShareIdentity(paths.global, paths.projectLocal) ||
			filesShareIdentity(paths.project, paths.projectLocal) ||
			filesShareIdentity(paths.credentials, paths.global) ||
			filesShareIdentity(paths.credentials, paths.project) ||
			filesShareIdentity(paths.credentials, paths.projectLocal)
		)
			throw new SettingsServiceError(
				400,
				"Global, Project, and Credentials settings must use different files.",
			);
		if (
			hasUnsafeConfigSymlinkAncestor(
				paths[scope],
				scope === "project" ? projectRoot : undefined,
			)
		)
			throw new SettingsServiceError(
				400,
				"Configuration file path must not traverse symlinks.",
			);
		try {
			const stat = lstatSync(paths[scope]);
			if (stat.isSymbolicLink() || !stat.isFile()) {
				throw new SettingsServiceError(
					400,
					"Configuration file must be a regular file, not a symlink.",
				);
			}
		} catch (error) {
			if (error instanceof SettingsServiceError) throw error;
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw new SettingsServiceError(
					400,
					"Configuration file could not be inspected.",
				);
			}
		}
		if (layers.diagnostics.length)
			throw new SettingsServiceError(
				400,
				"Repair the malformed or unreadable configuration file before saving settings.",
			);
		if (request.revision !== layers.revisions[scope])
			throw new SettingsServiceError(
				409,
				"Settings changed on disk. Reload before saving.",
			);
		const updated = structuredClone(
			scope === "global" ? layers.globalValue : layers.projectValue,
		);
		const changedKeys = new Set(request.changes.map((c) => c.key));
		for (const change of request.changes) {
			const field = SETTINGS_FIELDS.find(
				(candidate) => candidate.key === change.key,
			);
			if (!field) throw new SettingsServiceError(400, "Unknown settings field.");
			if (field.section === "attachments" && scope !== "global")
				throw new SettingsServiceError(400, "Attachment retention can only be changed in Global settings.");
			if (
				scope !== "global" &&
				field.key.endsWith(".local_oauth_enabled")
			) {
				throw new SettingsServiceError(400, "Local OAuth enablement can only be changed in Global settings.");
			}
			if (
				scope !== "global" &&
				(field.key === "models.proxies" ||
					field.key === "models.default_proxy_id" ||
					(field.key.endsWith(".proxy_id") && !(change.reset && field.key === "models.providers.gateway.proxy_id")))
			) {
				throw new SettingsServiceError(400, "Model proxy settings can only be changed in Global settings.");
			}
			let value: unknown = change.value;
			if (change.reset !== true && field.type === "mcp_servers") {
				try { value = decodeMcpServersEdit(change.value, getField(updated, field.key)); }
				catch (error) { throw new SettingsServiceError(400, error instanceof Error ? error.message : "Invalid MCP server configuration."); }
			} else if (change.reset !== true && field.type === "custom_providers") {
				try { value = decodeCustomProvidersEdit(change.value, getField(updated, field.key)); }
				catch (error) { throw new SettingsServiceError(400, error instanceof Error ? error.message : "Invalid custom provider configuration."); }
				if (
					scope !== "global" &&
					Array.isArray(value) &&
					value.some((entry) => isConfigRecord(entry) && typeof entry.proxy_id === "string" && entry.proxy_id.trim())
				) {
					throw new SettingsServiceError(400, "Model proxy settings can only be changed in Global settings.");
				}
			} else if (change.reset !== true && field.type === "model_proxies") {
				try { value = decodeModelProxiesEdit(change.value, getField(updated, field.key)); }
				catch (error) { throw new SettingsServiceError(400, error instanceof Error ? error.message : "Invalid model proxy configuration."); }
			} else if (change.reset !== true && field.type === "model_aliases") {
				try { value = decodeModelAliasesEdit(change.value); }
				catch (error) { throw new SettingsServiceError(400, error instanceof Error ? error.message : "Invalid model alias configuration."); }
			} else if (change.reset !== true) validateField(field, change.value, projectRoot);
			const previousValue = getField(updated, field.key);
			setField(
				updated,
				field.key,
				change.reset === true ? undefined : value,
			);
			// If a provider base_url changed without an explicit api_key update in the same save,
			// drop the previously bound key so it is never rebound to a different endpoint.
			if (
				field.key.startsWith("models.providers.") &&
				field.key.endsWith(".base_url")
			) {
				const providerId = field.key.split(".")[2];
				const apiKeyField = `models.providers.${providerId}.api_key`;
				if (!changedKeys.has(apiKeyField) && previousValue !== (change.reset === true ? undefined : value)) {
					setField(updated, apiKeyField, undefined);
				}
			}
		}
		const { cleanConfig, credentials: extractedCredentials } =
			extractSecretsFromConfig(updated);
		const previousCredentials =
			scope === "global"
				? layers.credentials.global
				: layers.credentials.workspace;
		const nextScopedCredentials = mergeUpdatedScopedCredentials({
			existing: previousCredentials,
			extracted: extractedCredentials,
			changedKeys,
		});
		if (findPlaintextSecrets(cleanConfig).length > 0) {
			throw new SettingsServiceError(
				400,
				"Plaintext secrets cannot be written to configuration files.",
			);
		}
		if (
			!isScopedCredentialsEmpty(nextScopedCredentials) &&
			!validateCredentialsStoreRecord({
				version: 1,
				global: nextScopedCredentials,
			})
		) {
			throw new SettingsServiceError(
				400,
				"One or more credentials contain invalid characters or structure.",
			);
		}
		const effectiveGlobal =
			scope === "global" ? updated : layers.globalValue;
		const projectMergedFiles =
			scope === "project"
				? mergeConfigRecords(cleanConfig, layers.projectLocal.value ?? {})
				: mergeConfigRecords(
						layers.project.value ?? {},
						layers.projectLocal.value ?? {},
					);
		const effectiveWorkspaceCredentials =
			scope === "project"
				? nextScopedCredentials
				: layers.credentials.workspace;
		const effectiveProject =
			scope === "project"
				? applyScopedCredentials(projectMergedFiles, nextScopedCredentials)
				: layers.projectEffectiveValue;
		const merged = mergeHydratedConfigLayers({
			globalValue: effectiveGlobal,
			projectEffectiveValue: effectiveProject,
			projectMergedFiles,
			workspaceCredentials: effectiveWorkspaceCredentials,
		});
		if (scope === "global") validateEffective(updated, projectRoot);
		validateEffective(merged, projectRoot);
		const touchedModelSelection = request.changes.some(
			(change) =>
				change.reset !== true &&
				change.key.startsWith("models.") &&
				(change.key.endsWith("model_id") ||
					change.key.endsWith("reasoning_effort") ||
					change.key.endsWith("provider_id") ||
					change.key === "models.aliases"),
		);
		if (touchedModelSelection) {
			const resolvedModels = resolveProductModelRuntimeConfig(
				merged.models as AuthoredModelRuntimeConfig | undefined,
			);
			if (resolvedModels.ok) {
				const cfg = resolvedModels.config;
				const checks: Array<{
					providerId: string;
					modelId: string;
					reasoningEffort?: string;
				}> = [
					{
						providerId: cfg.defaultProviderId,
						modelId: cfg.defaultModelId,
						reasoningEffort: cfg.providers[cfg.defaultProviderId]?.reasoningEffort,
					},
					...Object.values(cfg.selections).map((slot) => ({
						providerId: slot.providerId,
						modelId: slot.modelId,
						reasoningEffort:
							slot.reasoningEffort ??
							cfg.providers[slot.providerId]?.reasoningEffort,
					})),
					...(cfg.teammateDefault
						? [
								{
									providerId: cfg.teammateDefault.providerId,
									modelId: cfg.teammateDefault.modelId,
									reasoningEffort:
										cfg.teammateDefault.reasoningEffort ??
										cfg.providers[cfg.teammateDefault.providerId]?.reasoningEffort,
								},
							]
						: []),
					...(cfg.aliases ?? []).map((alias) => ({
						providerId: alias.providerId,
						modelId: alias.modelId,
					})),
				];
				for (const item of checks) {
					if (cfg.providers[item.providerId]?.authSource === "unavailable") continue;
					const check = validateModelAndReasoningEffort({
						providerId: item.providerId,
						modelId: item.modelId,
						explicitModelId: item.modelId,
						explicitReasoningEffort: item.reasoningEffort,
					});
					if (!check.ok) {
						throw new SettingsServiceError(400, check.message);
					}
				}
			}
		}
		// Acquire cross-process lock around credentials + target config commit so
		// concurrent writers for different workspaces merge cleanly and two-file
		// commits can roll back without clobbering sibling updates.
		const credentialsChanged =
			scopedCredentialsDigest(nextScopedCredentials) !==
			scopedCredentialsDigest(previousCredentials);
		const existingCleanConfig = layers[scope].value ?? {};
		const configBodyChanged =
			JSON.stringify(cleanConfig) !== JSON.stringify(existingCleanConfig);
		const shouldWriteConfig =
			(!layers[scope].exists && Object.keys(cleanConfig).length > 0) ||
			(layers[scope].exists && (configBodyChanged || !credentialsChanged));
		const renameFn = input.commitRename ?? renameSync;
		const targetMode = scope === "global" ? 0o600 : 0o644;

		try {
			withCredentialsLock(paths.credentials, () => {
				if (
					filesShareIdentity(paths.global, paths.project) ||
					filesShareIdentity(paths.project, paths.credentials) ||
					filesShareIdentity(paths.projectLocal, paths.credentials) ||
					filesShareIdentity(paths.global, paths.credentials) ||
					hasUnsafeConfigSymlinkAncestor(
						paths[scope],
						scope === "project" ? projectRoot : undefined,
					)
				) {
					throw new SettingsServiceError(
						400,
						"Configuration file path is unsafe or aliases the credentials store.",
					);
				}

				const latestCreds = readCredentialsFileSync(paths.credentials);
				if (latestCreds.diagnostics.length > 0) {
					throw new SettingsServiceError(
						400,
						"Repair the malformed or unreadable configuration file before saving settings.",
					);
				}
				const currentRevisions = diskScopeRevisionsSync(readInput);
				if (
					currentRevisions.global !== layers.revisions.global ||
					currentRevisions.project !== layers.revisions.project
				) {
					throw new SettingsServiceError(
						409,
						"Settings changed on disk. Reload before saving.",
					);
				}

				let configSnapshot: {
					exists: boolean;
					content?: Buffer;
					mode: number;
				} = { exists: false, mode: targetMode };
				if (shouldWriteConfig && existsSync(paths[scope])) {
					const st = lstatSync(paths[scope]);
					if (st.isSymbolicLink() || !st.isFile()) {
						throw new SettingsServiceError(
							400,
							"Configuration file must be a regular file, not a symlink.",
						);
					}
					configSnapshot = {
						exists: true,
						content: readFileSync(paths[scope]),
						mode: st.mode & 0o777,
					};
				}

				let credsTmp: string | undefined;
				let configTmp: string | undefined;
				let configCommitted = false;
				try {
					if (credentialsChanged) {
						const nextRecord = structuredClone(
							latestCreds.value ?? { version: 1 as const },
						);
						if (scope === "global") {
							if (isScopedCredentialsEmpty(nextScopedCredentials)) {
								delete nextRecord.global;
							} else {
								nextRecord.global = nextScopedCredentials;
							}
						} else if (isScopedCredentialsEmpty(nextScopedCredentials)) {
							if (layers.credentials.workspaceId && nextRecord.workspaces) {
								delete nextRecord.workspaces[layers.credentials.workspaceId];
							}
						} else {
							const workspaceId =
								layers.credentials.workspaceId ??
								ensureWorkspaceId({
									projectRoot,
									nimblingsHome: workspaceIndexHome,
								});
							nextRecord.workspaces = {
								...(nextRecord.workspaces ?? {}),
								[workspaceId]: nextScopedCredentials,
							};
						}
						credsTmp = stageCredentialsTempFile(paths.credentials, nextRecord);
					}
					if (shouldWriteConfig) {
						if (
							scope === "project" &&
							resolve(dirname(paths.project)) === resolve(projectRoot, ".nimblings")
						) {
							ensureNimblingsGitignore(dirname(paths.project));
						}
						configTmp = stageConfigTempFile(
							paths[scope],
							cleanConfig,
							targetMode,
						);
					}
					if (configTmp) {
						renameFn(configTmp, paths[scope]);
						configCommitted = true;
						configTmp = undefined;
					}
					if (credsTmp) {
						renameFn(credsTmp, paths.credentials);
						credsTmp = undefined;
					}
				} catch (error) {
					if (configTmp) {
						try {
							unlinkSync(configTmp);
						} catch {
							// Best-effort cleanup.
						}
					}
					if (credsTmp) {
						try {
							unlinkSync(credsTmp);
						} catch {
							// Best-effort cleanup.
						}
					}
					if (configCommitted) {
						restoreConfigSnapshot(paths[scope], configSnapshot);
					}
					throw error;
				}
			});
		} catch (error) {
			if (error instanceof SettingsServiceError) throw error;
			throw new SettingsServiceError(
				400,
				"Settings could not be saved. Check configuration file permissions.",
			);
		}
		return read();
	}
		return {
		read: () => read({ mode: "none" }),
		refreshProviders: async (raw?: unknown) => {
			const targetId = parseRefreshProviderTarget(raw);
			if (targetId === "") {
				throw new SettingsServiceError(400, "Provide a valid provider_id to refresh.");
			}
			const dto = await read(
				targetId ? { mode: "single", providerId: targetId } : { mode: "all" },
			);
			if (targetId && (!dto.provider_catalog || !Object.hasOwn(dto.provider_catalog, targetId))) {
				throw new SettingsServiceError(404, `Provider "${targetId}" was not found.`);
			}
			return dto;
		},
		async warmupProviderCatalog(): Promise<void> {
			if (isTestEnv() || !allowNetworkDiscovery) return;
			try {
				const layers = await readLayeredConfig(readInput);
				const effective = resolvedSettingsValues(layers.value);
				const catalog = await buildProviderCatalog(
					effective,
					layers.globalValue.models,
					layers.globalValue,
					layers.global.exists,
					{ mode: "all" },
				);
				const summary = Object.values(catalog)
					.filter((entry) => entry.admitted)
					.map((entry) => `${entry.id}:${entry.models.length}`)
					.join(", ");
				if (summary) {
					console.log(`[nimblings] Model catalog warmed up (${summary})`);
				}
			} catch (error) {
				console.warn(
					`[nimblings] Model catalog warmup failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
		save(scope, raw) {
			if (applying)
				return Promise.reject(
					new SettingsServiceError(
						409,
						"Settings are being applied. Wait before saving.",
					),
				);
			const task = writeQueue.then(() => save(scope, raw));
			writeQueue = task.then(
				() => undefined,
				() => undefined,
			);
			return task;
		},
		async reconnectMcp(raw) {
			if (applying) throw new SettingsServiceError(409, "Settings are being applied or MCP is reconnecting.");
			if (!input.reconnectMcpRuntime) throw new SettingsServiceError(400, "MCP reconnect is unavailable on this host.");
			if (!isConfigRecord(raw) || Object.keys(raw).some((key) => !["revisions", "server_id"].includes(key)) || typeof raw.server_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.server_id)) throw new SettingsServiceError(400, "Provide a valid MCP server ID and current settings revisions.");
			const revisions = validateApply({revisions: raw.revisions});
			const assertCurrent = () => {
				const current = diskScopeRevisionsSync(readInput);
				if (current.global !== revisions.global || current.project !== revisions.project || activeRevisions.global !== revisions.global || activeRevisions.project !== revisions.project) throw new SettingsServiceError(409, "Reload and apply saved settings before reconnecting MCP.");
			};
			applying = true;
			try {
				await writeQueue;
				assertCurrent();
				const layers = await readLayeredConfig(readInput);
				if (layers.diagnostics.length > 0) {
					throw new SettingsServiceError(
						400,
						"Repair the malformed or unreadable configuration file before reconnecting MCP.",
					);
				}
				if (!input.readMcpRuntime?.().servers.some((server) => server.server_id === raw.server_id)) throw new SettingsServiceError(400, "MCP server is not configured in this runtime.");
				await input.reconnectMcpRuntime(raw.server_id, assertCurrent);
			} catch (error) {
				if (error instanceof SettingsServiceError) throw error;
				throw new SettingsServiceError(400, "MCP reconnect failed. Check the server state and configuration.");
			} finally { applying = false; }
			return read();
		},
		async apply(raw) {
			if (applying)
				throw new SettingsServiceError(409, "Settings are already being applied.");
			if (!input.applyRuntime)
				throw new SettingsServiceError(
					400,
					"Apply is unavailable on this host. Restart the host to use saved settings.",
				);
			const revisions = validateApply(raw);
			applying = true;
			try {
				await writeQueue;
				const assertCurrent = () => {
					const current = diskScopeRevisionsSync(readInput);
					if (
						current.global !== revisions.global ||
						current.project !== revisions.project
					)
						throw new SettingsServiceError(
							409,
							"Settings changed on disk. Reload before applying.",
						);
				};
				assertCurrent();
				const loaded = await loadProjectConfig({
					...readInput,
					userHome: input.userHome,
				});
				if (
					loaded.diagnostics.some(
						(diagnostic) =>
							!diagnostic.code.endsWith("unknown_section") &&
							!diagnostic.code.endsWith("unknown_field"),
					)
				)
					throw new SettingsServiceError(
						400,
						"The saved configuration is invalid. Repair it before applying settings.",
					);
				const layers = await readLayeredConfig(readInput);
				validateEffective(layers.value, projectRoot);
				assertCurrent();
				if (
					loaded.source.revisions?.global !== revisions.global ||
					loaded.source.revisions?.project !== revisions.project
				)
					throw new SettingsServiceError(
						409,
						"Settings changed on disk. Reload before applying.",
					);
				if (
					activeRevisions.global !== revisions.global ||
					activeRevisions.project !== revisions.project
				) {
					await input.applyRuntime(loaded, assertCurrent);
					activeRevisions = { ...revisions };
				}
			} catch (error) {
				if (error instanceof SettingsServiceError) throw error;
				throw new SettingsServiceError(
					400,
					"Settings could not be applied. The previous runtime configuration is still active.",
				);
			} finally {
				applying = false;
			}
			return read();
		},
	};
}
