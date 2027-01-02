import { isConfigRecord } from "./configFiles";
import type { ResolvedModelRuntimeConfig } from "./modelRuntimeConfig";
import { hasExplicitModelConfig, resolveSetupConfig, type SetupState } from "./setupConfig";

export type LocalOAuthProviderId = "openai" | "anthropic";

export type ProviderAccessReason =
	| "setup_pending"
	| "not_added"
	| "disabled"
	| "credential_missing"
	| "credential_expired";

export type ProviderAccessDecision = {
	providerId: string;
	authSource: string;
	admitted: boolean;
	reason?: ProviderAccessReason;
};

function readProviderRecord(
	config: unknown,
	providerId: LocalOAuthProviderId,
): Record<string, unknown> | undefined {
	if (!isConfigRecord(config)) return undefined;
	const models = config.models;
	if (!isConfigRecord(models)) return undefined;
	const providers = models.providers;
	if (!isConfigRecord(providers)) return undefined;
	const entry = providers[providerId];
	return isConfigRecord(entry) ? entry : undefined;
}

export function resolveLocalOAuthAdmission(input: {
	providerId: LocalOAuthProviderId;
	globalConfig: unknown;
	effectiveConfig: unknown;
	globalConfigExists: boolean;
}): { admitted: boolean; reason?: ProviderAccessReason } {
	const globalProvider = readProviderRecord(input.globalConfig, input.providerId);
	const effectiveProvider = readProviderRecord(
		input.effectiveConfig,
		input.providerId,
	);
	const expectedOAuthSource =
		input.providerId === "openai" ? "codex_chatgpt" : "claude_oauth";

	if (globalProvider?.auth_source === "unavailable") {
		return { admitted: false, reason: "disabled" };
	}
	if (
		globalProvider?.auth_source === "api_key" ||
		globalProvider?.auth_source === "api_key_env"
	) {
		return { admitted: false, reason: "not_added" };
	}
	if (globalProvider?.local_oauth_enabled === false) {
		return { admitted: false, reason: "disabled" };
	}
	if (effectiveProvider?.local_oauth_enabled === false) {
		return { admitted: false, reason: "disabled" };
	}
	if (globalProvider?.local_oauth_enabled === true) {
		return { admitted: true };
	}

	const setup = resolveSetupConfig(
		isConfigRecord(input.globalConfig) ? input.globalConfig.setup : undefined,
	).config;
	const globalHasExplicitModels = hasExplicitModelConfig(input.globalConfig);

	if (setup.explicit) {
		if (setup.state === "pending" || setup.state === "in_progress") {
			return { admitted: false, reason: "setup_pending" };
		}
		if (globalProvider?.auth_source === expectedOAuthSource) {
			return { admitted: true };
		}
		return { admitted: false, reason: "not_added" };
	}

	if (!input.globalConfigExists && !globalHasExplicitModels) {
		return { admitted: false, reason: "setup_pending" };
	}
	if (globalProvider?.auth_source === expectedOAuthSource) {
		return { admitted: true };
	}
	if (globalHasExplicitModels) {
		return { admitted: false, reason: "not_added" };
	}
	return { admitted: false, reason: "setup_pending" };
}

export function resolveBuiltInProviderAccess(input: {
	providerId: LocalOAuthProviderId;
	globalConfig: unknown;
	effectiveConfig: unknown;
	globalConfigExists: boolean;
	readEnv: (name: string) => string | undefined;
}): ProviderAccessDecision {
	const effectiveProvider = readProviderRecord(
		input.effectiveConfig,
		input.providerId,
	);
	const globalProvider = readProviderRecord(input.globalConfig, input.providerId);
	const authSourceRaw =
		typeof effectiveProvider?.auth_source === "string"
			? effectiveProvider.auth_source
			: typeof globalProvider?.auth_source === "string"
				? globalProvider.auth_source
				: undefined;
	const oauthSource =
		input.providerId === "openai" ? "codex_chatgpt" : "claude_oauth";

	if (authSourceRaw === oauthSource || authSourceRaw === undefined) {
		const oauthAdmission = resolveLocalOAuthAdmission({
			providerId: input.providerId,
			globalConfig: input.globalConfig,
			effectiveConfig: input.effectiveConfig,
			globalConfigExists: input.globalConfigExists,
		});
		if (authSourceRaw === oauthSource) {
			return {
				providerId: input.providerId,
				authSource: oauthSource,
				admitted: oauthAdmission.admitted,
				...(oauthAdmission.reason ? { reason: oauthAdmission.reason } : {}),
			};
		}
		const apiKeyDirect =
			typeof effectiveProvider?.api_key === "string"
				? effectiveProvider.api_key.trim()
				: "";
		const apiKeyEnv =
			typeof effectiveProvider?.api_key_env === "string"
				? effectiveProvider.api_key_env.trim()
				: "";
		if (apiKeyDirect || (apiKeyEnv && input.readEnv(apiKeyEnv)?.trim())) {
			return {
				providerId: input.providerId,
				authSource: apiKeyDirect ? "api_key" : "api_key_env",
				admitted: true,
			};
		}
		return {
			providerId: input.providerId,
			authSource: oauthSource,
			admitted: oauthAdmission.admitted,
			...(oauthAdmission.reason ? { reason: oauthAdmission.reason } : {}),
		};
	}

	if (authSourceRaw === "api_key") {
		const apiKeyDirect =
			typeof effectiveProvider?.api_key === "string"
				? effectiveProvider.api_key.trim()
				: "";
		return apiKeyDirect
			? { providerId: input.providerId, authSource: "api_key", admitted: true }
			: {
					providerId: input.providerId,
					authSource: "api_key",
					admitted: false,
					reason: "credential_missing",
				};
	}

	if (authSourceRaw === "api_key_env") {
		const apiKeyDirect =
			typeof effectiveProvider?.api_key === "string"
				? effectiveProvider.api_key.trim()
				: "";
		const envName =
			typeof effectiveProvider?.api_key_env === "string" &&
			effectiveProvider.api_key_env.trim()
				? effectiveProvider.api_key_env.trim()
				: input.providerId === "openai"
					? "OPENAI_API_KEY"
					: "ANTHROPIC_API_KEY";
		const resolved = apiKeyDirect || input.readEnv(envName)?.trim() || "";
		return resolved
			? {
					providerId: input.providerId,
					authSource: "api_key_env",
					admitted: true,
				}
			: {
					providerId: input.providerId,
					authSource: "api_key_env",
					admitted: false,
					reason: "credential_missing",
				};
	}

	return {
		providerId: input.providerId,
		authSource: authSourceRaw,
		admitted: false,
		reason: "disabled",
	};
}

export function resolveEffectiveSetupState(input: {
	globalConfig: unknown;
	effectiveConfig: unknown;
	globalConfigExists: boolean;
	hasConfigDiagnostics: boolean;
}): { state: SetupState; needsSetup: boolean } {
	const setup = resolveSetupConfig(
		isConfigRecord(input.globalConfig) ? input.globalConfig.setup : undefined,
	).config;
	if (setup.explicit) {
		return {
			state: setup.state,
			needsSetup: setup.state === "pending" || setup.state === "in_progress",
		};
	}
	if (input.hasConfigDiagnostics) {
		return { state: "completed", needsSetup: false };
	}
	if (hasExplicitModelConfig(input.globalConfig)) {
		return { state: "completed", needsSetup: false };
	}
	return { state: "pending", needsSetup: true };
}

const BUILTIN_DEFAULT_URLS: Record<string, string> = {
	openai: "https://api.openai.com/v1",
	anthropic: "https://api.anthropic.com/v1",
};

const BUILTIN_DEFAULT_ENV_VARS: Record<string, string> = {
	openai: "OPENAI_API_KEY",
	anthropic: "ANTHROPIC_API_KEY",
};

export function resolveBuiltInBaseUrl(input: {
	providerId: "openai" | "anthropic";
	configuredBaseUrl?: string;
	readEnv?: (name: string) => string | undefined;
}): string {
	const configured = input.configuredBaseUrl?.trim();
	if (configured) return configured.replace(/\/+$/, "");
	const envName =
		input.providerId === "anthropic" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL";
	let envVal: string | undefined;
	try {
		envVal = input.readEnv?.(envName)?.trim();
	} catch {
		envVal = undefined;
	}
	if (envVal && /^https?:\/\//i.test(envVal)) {
		return envVal.replace(/\/+$/, "");
	}
	return BUILTIN_DEFAULT_URLS[input.providerId] ?? "";
}

function normalizeBaseUrlForBinding(
	url: string | undefined,
	providerId: string,
	readEnv?: (name: string) => string | undefined,
): string {
	const resolved =
		providerId === "openai" || providerId === "anthropic"
			? resolveBuiltInBaseUrl({
					providerId,
					configuredBaseUrl: url,
					readEnv,
				})
			: typeof url === "string"
				? url.trim()
				: "";
	if (!resolved) return "";
	try {
		const parsed = new URL(resolved);
		const path = parsed.pathname.replace(/\/+$/, "");
		return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}`;
	} catch {
		return resolved.replace(/\/+$/, "").toLowerCase();
	}
}

export function resolveEnvKeyAdmission(input: {
	providerId: string;
	apiKeyEnv: string | undefined;
	baseUrl: string | undefined;
	globalConfig: unknown;
	readEnv?: (name: string) => string | undefined;
}): { admitted: boolean; reason?: ProviderAccessReason } {
	const envName = typeof input.apiKeyEnv === "string" ? input.apiKeyEnv.trim() : "";
	if (!envName) {
		return { admitted: false, reason: "not_added" };
	}
	const targetUrl = normalizeBaseUrlForBinding(
		input.baseUrl,
		input.providerId,
		input.readEnv,
	);
	const globalModels =
		isConfigRecord(input.globalConfig) && isConfigRecord(input.globalConfig.models)
			? input.globalConfig.models
			: undefined;
	if (!globalModels) {
		return { admitted: false, reason: "not_added" };
	}

	if (
		input.providerId === "openai" ||
		input.providerId === "anthropic" ||
		input.providerId === "gateway"
	) {
		const rawProviders = isConfigRecord(globalModels.providers)
			? globalModels.providers
			: undefined;
		const rawProvider = rawProviders ? rawProviders[input.providerId] : undefined;
		const globalProvider = isConfigRecord(rawProvider) ? rawProvider : undefined;
		if (!globalProvider) {
			return { admitted: false, reason: "not_added" };
		}
		if (globalProvider.auth_source === "unavailable") {
			return { admitted: false, reason: "disabled" };
		}
		const globalAuth = globalProvider.auth_source;
		const isExplicitEnvAuth =
			globalAuth === "api_key_env" ||
			(globalAuth === undefined &&
				((typeof globalProvider.api_key_env === "string" &&
					globalProvider.api_key_env.trim().length > 0) ||
					(input.providerId !== "gateway" &&
						typeof globalProvider.model_id === "string" &&
						globalProvider.model_id.trim().length > 0)));
		if (!isExplicitEnvAuth) {
			return { admitted: false, reason: "not_added" };
		}
		const globalBaseUrl = normalizeBaseUrlForBinding(
			typeof globalProvider.base_url === "string" ? globalProvider.base_url : undefined,
			input.providerId,
			input.readEnv,
		);
		if (globalBaseUrl !== targetUrl) {
			return { admitted: false, reason: "not_added" };
		}
		const globalEnvName =
			typeof globalProvider.api_key_env === "string" &&
			globalProvider.api_key_env.trim()
				? globalProvider.api_key_env.trim()
				: typeof globalProvider.base_url === "string" &&
					  globalProvider.base_url.trim()
					? ""
					: (BUILTIN_DEFAULT_ENV_VARS[input.providerId] ?? "");
		if (!globalEnvName || globalEnvName !== envName) {
			return { admitted: false, reason: "not_added" };
		}
		return { admitted: true };
	}

	const globalCustom = Array.isArray(globalModels.custom_providers)
		? globalModels.custom_providers
		: [];
	for (const item of globalCustom) {
		if (!isConfigRecord(item) || typeof item.id !== "string") continue;
		if (item.id.trim() !== input.providerId) continue;
		if (item.auth_source === "api_key") {
			return { admitted: false, reason: "not_added" };
		}
		const globalEnvName =
			typeof item.api_key_env === "string" ? item.api_key_env.trim() : "";
		const globalBaseUrl = normalizeBaseUrlForBinding(
			typeof item.base_url === "string" ? item.base_url : undefined,
			input.providerId,
		);
		if (globalEnvName === envName && globalBaseUrl === targetUrl && globalBaseUrl !== "") {
			return { admitted: true };
		}
		return { admitted: false, reason: "not_added" };
	}
	return { admitted: false, reason: "not_added" };
}

export function applyProviderAccessPolicy(
	config: ResolvedModelRuntimeConfig,
	input: {
		globalConfig: unknown;
		effectiveConfig: unknown;
		globalConfigExists: boolean;
	},
): ResolvedModelRuntimeConfig {
	let changed = false;
	const nextProviders = { ...config.providers };
	for (const [providerId, provider] of Object.entries(nextProviders)) {
		if (!provider) continue;
		if (provider.authSource === "unavailable") {
			if (provider.apiKeyEnv !== "") {
				nextProviders[providerId] = { ...provider, apiKeyEnv: "" };
				changed = true;
			}
			continue;
		}
		const isLocalOAuth =
			(providerId === "openai" && provider.authSource === "codex_chatgpt") ||
			(providerId === "anthropic" && provider.authSource === "claude_oauth");
		if (isLocalOAuth && (providerId === "openai" || providerId === "anthropic")) {
			const admission = resolveLocalOAuthAdmission({
				providerId,
				globalConfig: input.globalConfig,
				effectiveConfig: input.effectiveConfig,
				globalConfigExists: input.globalConfigExists,
			});
			if (!admission.admitted) {
				nextProviders[providerId] = {
					...provider,
					authSource: "unavailable",
					apiKeyEnv: "",
				};
				changed = true;
			}
			continue;
		}
		if (provider.authSource === "api_key_env") {
			const envAdmission = resolveEnvKeyAdmission({
				providerId,
				apiKeyEnv: provider.apiKeyEnv,
				baseUrl: provider.baseUrl,
				globalConfig: input.globalConfig,
			});
			if (!envAdmission.admitted) {
				nextProviders[providerId] = {
					...provider,
					...(envAdmission.reason === "disabled"
						? { authSource: "unavailable" as const }
						: {}),
					apiKeyEnv: "",
				};
				changed = true;
			}
		}
	}
	return changed ? { ...config, providers: nextProviders } : config;
}
