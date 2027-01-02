import { MODEL_REASONING_EFFORTS, type ModelReasoningEffort } from "../core";
import { type ModelLimitsOverrides, parseModelLimitsOverrides } from "../core";
import { isConfigRecord } from "./configFiles";
import { optionalBoolean } from "./configFieldReaders";
import type { ConfigDiagnostic } from "./configDiagnostic";
import {
	defaultPortForProxyProtocol,
	isSafeEndpointUrl,
	isSafeProxyUrl,
	isValidModelProxyId,
	normalizeProxyUrl,
} from "./credentialsStore";

export const MODEL_PROXY_DIRECT = "direct" as const;

export type ModelProxyProtocol = "http" | "https" | "socks5" | "socks5h";

export type AuthoredModelProxyConfig = {
	id: string;
	label?: string;
	url: string;
	username?: string;
	password?: string;
};

export type ResolvedModelProxyConfig = {
	id: string;
	label: string;
	protocol: ModelProxyProtocol;
	url: string;
	host: string;
	port: number;
	username?: string;
	password?: string;
};

export type ResolvedEffectiveModelProxy =
	| { mode: "system" }
	| { mode: "direct" }
	| { mode: "proxy"; proxy: ResolvedModelProxyConfig };

export const MODEL_RUNTIME_SLOTS = [
	"flow_runtime",
	"captain_graph_generator",
	"nimbling_agent",
] as const;

export type ModelRuntimeSlot = (typeof MODEL_RUNTIME_SLOTS)[number];

export type BuiltInModelProviderId = "openai" | "anthropic" | "gateway";
export type ModelProviderId = string;

export type CustomProviderProtocol = "openai_responses" | "anthropic_messages";

export type AuthoredCustomProviderConfig = {
	id: string;
	label?: string;
	protocol: CustomProviderProtocol;
	base_url: string;
	auth_source?: "api_key" | "api_key_env";
	api_key?: string;
	api_key_env?: string;
	default_model_id?: string;
	proxy_id?: string;
};

export type ResolvedCustomProviderConfig = {
	id: string;
	label: string;
	protocol: CustomProviderProtocol;
	baseUrl: string;
	authSource: "api_key" | "api_key_env";
	apiKey?: string;
	apiKeyEnv: string;
	defaultModelId?: string;
	proxyId?: string;
	effectiveProxy: ResolvedEffectiveModelProxy;
};

export type AuthoredModelAliasConfig = {
	name: string;
	provider_id: string;
	model_id: string;
};

export type ResolvedModelAliasConfig = {
	name: string;
	providerId: string;
	modelId: string;
};

export type ModelProviderAuthSource =
	| "api_key"
	| "api_key_env"
	| "codex_chatgpt"
	| "claude_oauth"
	| "unavailable";

export type AuthoredModelProviderConfig = {
	model_id?: string;
	base_url?: string;
	api_key_env?: string;
	api_key?: string;
	auth_source?: string;
	local_oauth_enabled?: boolean;
	reasoning_effort?: string;
	pricing?: AuthoredModelProviderPricingConfig;
	proxy_id?: string;
	[key: string]: unknown;
};

export type AuthoredModelProviderPricingConfig = {
	currency?: string;
	input_per_million_tokens?: number;
	cached_input_per_million_tokens?: number;
	output_per_million_tokens?: number;
	[key: string]: unknown;
};

export type AuthoredModelRuntimeSelection = {
	provider_id?: string;
	model_id?: string;
	reasoning_effort?: string;
	[key: string]: unknown;
};

export type AuthoredModelRuntimeConfig = {
	default_provider_id?: string;
	default_model_id?: string;
	providers?: {
		openai?: AuthoredModelProviderConfig;
		anthropic?: AuthoredModelProviderConfig;
		gateway?: AuthoredModelProviderConfig;
		[key: string]: unknown;
	};
	custom_providers?: AuthoredCustomProviderConfig[];
	proxies?: AuthoredModelProxyConfig[];
	default_proxy_id?: string;
	aliases?: AuthoredModelAliasConfig[];
	flow_runtime?: AuthoredModelRuntimeSelection;
	captain_graph_generator?: AuthoredModelRuntimeSelection;
	teammate_default?: AuthoredModelRuntimeSelection;
	nimbling_agent?: AuthoredModelRuntimeSelection;
	retry?: AuthoredModelRuntimeRetryConfig;
	debug?: {
		persist_raw_model_payloads?: boolean;
		[key: string]: unknown;
	};
	/** Per-model limit overrides keyed by model id or family prefix; see ModelLimitsOverride. */
	limits?: Record<string, unknown>;
	[key: string]: unknown;
};

export type AuthoredModelRuntimeRetryConfig = {
	enabled?: boolean;
	max_attempts?: number;
	base_delay_ms?: number;
	max_delay_ms?: number;
	[key: string]: unknown;
};

export type ResolvedModelProviderConfig = {
	providerId: ModelProviderId;
	label?: string;
	protocol?: CustomProviderProtocol;
	isCustom?: boolean;
	modelId: string;
	baseUrl?: string;
	apiKeyEnv: string;
	apiKey?: string;
	authSource: ModelProviderAuthSource | "unavailable";
	localOauthEnabled?: boolean;
	unavailableReason?: string;
	reasoningEffort?: ModelReasoningEffort;
	pricing?: ResolvedModelProviderPricingConfig;
	proxyId?: string;
	effectiveProxy?: ResolvedEffectiveModelProxy;
};

export type ResolvedModelProviderPricingConfig = {
	currency: string;
	inputPerMillionTokens?: number;
	cachedInputPerMillionTokens?: number;
	outputPerMillionTokens?: number;
};

export type ResolvedModelProviderRef = {
	provider_id: ModelProviderId;
	model_id: string;
};

export type ResolvedModelRuntimeSelection = {
	slot: ModelRuntimeSlot;
	providerId: ModelProviderId;
	modelId: string;
	model: ResolvedModelProviderRef;
	/** Explicit role override; absent inherits the selected provider effort. */
	reasoningEffort?: ModelReasoningEffort;
};

export type ResolvedModelRuntimeRetryConfig = {
	policy: ResolvedModelRuntimeRetryPolicy;
};

export type ResolvedModelRuntimeRetryPolicy = {
	max_attempts?: number | null;
	base_delay_ms?: number;
	max_delay_ms?: number;
};

export type ResolvedModelRuntimeConfig = {
	defaultProviderId: ModelProviderId;
	defaultModelId: string;
	providers: Partial<Record<ModelProviderId, ResolvedModelProviderConfig>>;
	customProviders?: ResolvedCustomProviderConfig[];
	proxies?: ResolvedModelProxyConfig[];
	defaultProxyId?: string;
	aliases?: ResolvedModelAliasConfig[];
	teammateDefault?: ResolvedModelRuntimeSelection;
	selections: Record<ModelRuntimeSlot, ResolvedModelRuntimeSelection>;
	retry?: ResolvedModelRuntimeRetryConfig;
	debug: {
		persistRawModelPayloads: boolean;
	};
	/** Settings overrides applied on top of the built-in and remote model limit tables. */
	modelLimits: ModelLimitsOverrides;
};

export type ResolvedModelsSection =
	| {
			configured: false;
			diagnostics: ConfigDiagnostic[];
	  }
	| {
			configured: true;
			ok: true;
			config: ResolvedModelRuntimeConfig;
			diagnostics: ConfigDiagnostic[];
	  }
	| {
			configured: true;
			ok: false;
			diagnostics: ConfigDiagnostic[];
	  };

export type ResolveModelRuntimeConfigResult =
	| {
			ok: true;
			config: ResolvedModelRuntimeConfig;
			diagnostics: ConfigDiagnostic[];
	  }
	| {
			ok: false;
			diagnostics: ConfigDiagnostic[];
	  };

const PROVIDER_IDS = ["openai", "anthropic", "gateway"] as const;

export const DEFAULT_OPENAI_MODEL_ID = "gpt-6.2-sol";

export const DEFAULT_PRODUCT_MODEL_RUNTIME_CONFIG: AuthoredModelRuntimeConfig =
	Object.freeze({
		default_provider_id: "openai",
		default_model_id: DEFAULT_OPENAI_MODEL_ID,
		providers: Object.freeze({
			openai: Object.freeze({
				model_id: DEFAULT_OPENAI_MODEL_ID,
				auth_source: "codex_chatgpt",
				reasoning_effort: "max",
			}),
		}),
		flow_runtime: Object.freeze({ provider_id: "openai" }),
		captain_graph_generator: Object.freeze({ provider_id: "openai" }),
		nimbling_agent: Object.freeze({ provider_id: "openai" }),
		debug: Object.freeze({ persist_raw_model_payloads: false }),
	});

export function resolveDefaultProductModelRuntimeConfig(): ResolvedModelRuntimeConfig {
	const resolved = resolveModelRuntimeConfig(
		DEFAULT_PRODUCT_MODEL_RUNTIME_CONFIG,
	);
	if (!resolved.ok) {
		throw new Error(
			`Built-in product model runtime is invalid: ${resolved.diagnostics
				.map((diagnostic) => diagnostic.message)
				.join("; ")}`,
		);
	}
	return resolved.config;
}

/** Sparse Settings overrides inherit product defaults without authoring them to disk. */
export function resolveProductModelRuntimeConfig(input: AuthoredModelRuntimeConfig | undefined): ResolveModelRuntimeConfigResult {
	if (input === undefined) return resolveModelRuntimeConfig(DEFAULT_PRODUCT_MODEL_RUNTIME_CONFIG);
	if (!isConfigRecord(input)) return resolveModelRuntimeConfig(input);
	if (input.providers === undefined) return resolveModelRuntimeConfig({ ...input, providers: DEFAULT_PRODUCT_MODEL_RUNTIME_CONFIG.providers });
	const openai = input.providers?.openai;
	if (isConfigRecord(input.providers) && openai === undefined)
		return resolveModelRuntimeConfig({ ...input, providers: { ...DEFAULT_PRODUCT_MODEL_RUNTIME_CONFIG.providers, ...input.providers } });
	// An explicit model_id keeps its auth/effort as written: the defaults are
	// merged in only when model_id is omitted.
	if (isConfigRecord(openai) && openai.model_id === undefined) {
		return resolveModelRuntimeConfig({ ...input, providers: { ...input.providers, openai: { ...DEFAULT_PRODUCT_MODEL_RUNTIME_CONFIG.providers?.openai, ...openai } } });
	}
	return resolveModelRuntimeConfig(input);
}

export function resolveModelsSection(
	value: Record<string, unknown> | undefined,
): ResolvedModelsSection {
	if (!value || value.models === undefined) {
		return { configured: false, diagnostics: [] };
	}
	const diagnostics: ConfigDiagnostic[] = [];
	const authored = authoredModelRuntimeConfigFromRecord(value, diagnostics);
	if (!authored) {
		return { configured: true, ok: false, diagnostics };
	}
	const resolved = resolveProductModelRuntimeConfig(authored);
	diagnostics.push(...resolved.diagnostics);
	if (!resolved.ok) {
		return { configured: true, ok: false, diagnostics };
	}
	return {
		configured: true,
		ok: true,
		config: resolved.config,
		diagnostics,
	};
}

function authoredModelRuntimeConfigFromRecord(
	value: Record<string, unknown>,
	diagnostics: ConfigDiagnostic[],
): AuthoredModelRuntimeConfig | undefined {
	return parseAuthoredModelRuntimeConfig(value.models, diagnostics);
}

export function parseAuthoredModelRuntimeConfig(
	value: unknown,
	diagnostics: ConfigDiagnostic[],
	path = "models",
): AuthoredModelRuntimeConfig | undefined {
	if (value === undefined) return undefined;
	if (!isConfigRecord(value)) {
		diagnostics.push({
			code: "model_runtime.section_invalid",
			message: "Project config models section must be an object.",
			path,
		});
		return undefined;
	}

	for (const key of Object.keys(value)) {
		if (
			key !== "default_provider_id" &&
			key !== "default_model_id" &&
			key !== "providers" &&
			key !== "custom_providers" &&
			key !== "proxies" &&
			key !== "default_proxy_id" &&
			key !== "aliases" &&
			key !== "flow_runtime" &&
			key !== "captain_graph_generator" &&
			key !== "teammate_default" &&
			key !== "nimbling_agent" &&
			key !== "retry" &&
			key !== "limits" &&
			key !== "debug"
		) {
			diagnostics.push({
				code: "model_runtime.unknown_field",
				message: `Unknown model runtime config field: ${key}`,
				path: `${path}.${key}`,
			});
		}
	}

	return value as AuthoredModelRuntimeConfig;
}

export function resolveModelRuntimeConfig(
	input: AuthoredModelRuntimeConfig | undefined,
): ResolveModelRuntimeConfigResult {
	const diagnostics: ConfigDiagnostic[] = [];
	const proxies = resolveModelProxies(input?.proxies, diagnostics);
	const proxyMap = new Map(proxies.map((proxy) => [proxy.id, proxy]));
	const defaultProxyId = resolveProxyReference(
		input?.default_proxy_id,
		"models.default_proxy_id",
		proxyMap,
		diagnostics,
	);
	const providers = resolveProviders(
		input?.providers,
		proxyMap,
		defaultProxyId,
		diagnostics,
	);
	const customProviders = resolveCustomProviders(
		input?.custom_providers,
		providers,
		proxyMap,
		defaultProxyId,
		diagnostics,
	);
	const customIds = new Set(customProviders.map((cp) => cp.id));
	const defaultProviderId = resolveProviderId(
		input?.default_provider_id ?? "openai",
		"models.default_provider_id",
		diagnostics,
		"model_runtime.default_provider_unknown",
		customIds,
	);
	// Preserve assignments after removing the legacy gateway. Never route them
	// through a different provider or reuse an environment credential.
	if (!providers.gateway && (defaultProviderId === "gateway" ||
		MODEL_RUNTIME_SLOTS.some((slot) => input?.[slot]?.provider_id === "gateway") ||
		input?.teammate_default?.provider_id === "gateway")) {
		providers.gateway = {
			providerId: "gateway",
			modelId: "unavailable",
			authSource: "unavailable",
			apiKeyEnv: "",
			unavailableReason: "The selected gateway is no longer configured. Choose another provider in Settings.",
		};
	}
	const defaultProvider = defaultProviderId
		? providers[defaultProviderId]
		: undefined;
	if (defaultProviderId && !defaultProvider) {
		diagnostics.push({
			code: "model_runtime.default_provider_missing",
			message: `Default model provider is not configured: ${defaultProviderId}`,
			path: `models.providers.${defaultProviderId}`,
		});
	}

	const explicitDefaultModelId = optionalNonEmptyString(
		input?.default_model_id,
		"models.default_model_id",
		diagnostics,
	);
	const defaultModelId =
		explicitDefaultModelId ?? defaultProvider?.modelId ?? "";
	const selections = resolveSelections({
		input,
		providers,
		customIds,
		defaultProviderId,
		defaultModelId,
		diagnostics,
	});
	const teammateDefault = input?.teammate_default
		? resolveSelection({
				slot: "captain_graph_generator",
				selection: input.teammate_default,
				providers,
				customIds,
				defaultProviderId,
				defaultModelId,
				diagnostics,
				pathOverride: "models.teammate_default",
			})
		: undefined;
	const aliases = resolveAliases(input?.aliases, providers, diagnostics);
	const retry = resolveRetry(input?.retry, diagnostics);
	const debug = resolveDebug(input?.debug, diagnostics);
	const parsedLimits = parseModelLimitsOverrides(input?.limits);
	for (const diagnostic of parsedLimits.diagnostics) {
		diagnostics.push({
			code: `model_runtime.limits_${diagnostic.code.replace(/^models\./, "").replace(/\./g, "_")}`,
			message: diagnostic.message,
			path: diagnostic.path.replace(/^models\./, "models.limits."),
		});
	}

	if (
		diagnostics.length > 0 ||
		!defaultProviderId ||
		!defaultModelId ||
		!selections
	) {
		return { ok: false, diagnostics };
	}

	return {
		ok: true,
		config: {
			defaultProviderId,
			defaultModelId,
			providers,
			...(customProviders.length ? { customProviders } : {}),
			...(proxies.length ? { proxies } : {}),
			...(defaultProxyId ? { defaultProxyId } : {}),
			...(aliases.length ? { aliases } : {}),
			...(teammateDefault ? { teammateDefault } : {}),
			selections,
			...(retry ? { retry } : {}),
			debug,
			modelLimits: parsedLimits.overrides,
		},
		diagnostics,
	};
}

function resolveProviders(
	providers: AuthoredModelRuntimeConfig["providers"] | undefined,
	proxyMap: ReadonlyMap<string, ResolvedModelProxyConfig>,
	defaultProxyId: string | undefined,
	diagnostics: ConfigDiagnostic[],
): Partial<Record<ModelProviderId, ResolvedModelProviderConfig>> {
	const resolved: Partial<
		Record<ModelProviderId, ResolvedModelProviderConfig>
	> = {};
	if (providers === undefined) return resolved;
	if (!isConfigRecord(providers)) {
		diagnostics.push({
			code: "model_runtime.providers_invalid",
			message: "models.providers must be an object.",
			path: "models.providers",
		});
		return resolved;
	}

	for (const key of Object.keys(providers)) {
		if (!isModelProviderId(key)) {
			diagnostics.push({
				code: "model_runtime.provider_unknown",
				message: `Unsupported model provider config: ${key}`,
				path: `models.providers.${key}`,
			});
			continue;
		}
		const value = providers[key];
		if (!isConfigRecord(value)) {
			diagnostics.push({
				code: "model_runtime.provider_invalid",
				message: `models.providers.${key} must be an object.`,
				path: `models.providers.${key}`,
			});
			continue;
		}
		for (const providerField of Object.keys(value)) {
			if (
				providerField !== "model_id" &&
				providerField !== "base_url" &&
				providerField !== "api_key_env" &&
				providerField !== "api_key" &&
				providerField !== "auth_source" &&
				!(providerField === "local_oauth_enabled" && key !== "gateway") &&
				providerField !== "reasoning_effort" &&
				providerField !== "pricing" &&
				providerField !== "proxy_id"
			) {
				diagnostics.push({
					code: "model_runtime.provider_field_unsupported",
					message: `Unsupported ${key} provider config field: ${providerField}`,
					path: `models.providers.${key}.${providerField}`,
				});
			}
		}
		if (value.local_oauth_enabled !== undefined && typeof value.local_oauth_enabled !== "boolean") {
			diagnostics.push({
				code: "model_runtime.local_oauth_invalid",
				message: "Local OAuth enabled must be a boolean.",
				path: `models.providers.${key}.local_oauth_enabled`,
			});
		}
		const proxyId = resolveProxyReference(
			value.proxy_id,
			`models.providers.${key}.proxy_id`,
			proxyMap,
			diagnostics,
		);
		const modelId = optionalNonEmptyString(
			value.model_id,
			`models.providers.${key}.model_id`,
			diagnostics,
		);
		const disabled = value.local_oauth_enabled === false &&
			(value.auth_source === "codex_chatgpt" || value.auth_source === "claude_oauth");
		if (!modelId && !disabled) continue;
		const baseUrl = resolveProviderBaseUrl(
			value.base_url,
			`models.providers.${key}.base_url`,
			diagnostics,
		);
		const authSourceRaw = resolveProviderAuthSource(
			value.auth_source,
			key,
			diagnostics,
		);
		let localOauthEnabled: boolean | undefined;
		if (value.local_oauth_enabled !== undefined) {
			if (typeof value.local_oauth_enabled === "boolean") {
				localOauthEnabled = value.local_oauth_enabled;
			} else {
				diagnostics.push({
					code: "model_runtime.local_oauth_enabled_invalid",
					message: `models.providers.${key}.local_oauth_enabled must be a boolean.`,
					path: `models.providers.${key}.local_oauth_enabled`,
				});
			}
		}
		const authSource: ModelProviderAuthSource =
			localOauthEnabled === false &&
			((key === "openai" && authSourceRaw === "codex_chatgpt") ||
				(key === "anthropic" && authSourceRaw === "claude_oauth"))
				? "unavailable"
				: authSourceRaw;
		const explicitApiKeyEnv = optionalNonEmptyString(
			value.api_key_env,
			`models.providers.${key}.api_key_env`,
			diagnostics,
		);
		const apiKeyEnv =
			authSource === "unavailable"
				? ""
				: (explicitApiKeyEnv ??
					(authSource === "api_key" || baseUrl ? "" : defaultApiKeyEnv(key)));
		const apiKey = optionalNonEmptyString(
			value.api_key,
			`models.providers.${key}.api_key`,
			diagnostics,
		);
		const reasoningEffort = resolveProviderReasoningEffort(
			value.reasoning_effort,
			key,
			diagnostics,
		);
		const pricing = resolveProviderPricing(
			value.pricing,
			`models.providers.${key}.pricing`,
			diagnostics,
		);
		if (disabled) {
			resolved[key] = {
				providerId: key,
				modelId: modelId ?? "unavailable",
				authSource: "unavailable",
				apiKeyEnv: "",
				unavailableReason: `Local OAuth is disabled for ${key} in Settings. Enable it or select another provider.`,
			};
			continue;
		}
		if (!modelId) continue;
		resolved[key] = {
			providerId: key,
			modelId,
			...(baseUrl ? { baseUrl } : {}),
			apiKeyEnv,
			...(apiKey ? { apiKey } : {}),
			authSource,
			...(localOauthEnabled !== undefined ? { localOauthEnabled } : {}),
			...(reasoningEffort ? { reasoningEffort } : {}),
			...(pricing ? { pricing } : {}),
			...(proxyId ? { proxyId } : {}),
			effectiveProxy: resolveEffectiveProxy(proxyId, defaultProxyId, proxyMap),
		};
	}
	return resolved;
}

function resolveProviderBaseUrl(
	value: unknown,
	path: string,
	diagnostics: ConfigDiagnostic[],
): string | undefined {
	const raw = optionalNonEmptyString(value, path, diagnostics);
	if (!raw) return undefined;
	if (!isSafeEndpointUrl(raw.trim())) {
		diagnostics.push({
			code: "model_runtime.base_url_invalid",
			message: `${path} must be a valid http(s) URL without embedded credentials or sensitive query parameters.`,
			path,
		});
		return undefined;
	}
	return raw.trim().replace(/\/+$/g, "");
}

function resolveProviderReasoningEffort(
	value: unknown,
	providerId: ModelProviderId,
	diagnostics: ConfigDiagnostic[],
	path = `models.providers.${providerId}.reasoning_effort`,
	_providerProtocol?: CustomProviderProtocol,
): ModelReasoningEffort | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "string" ||
		!MODEL_REASONING_EFFORTS.includes(value as ModelReasoningEffort)
	) {
		diagnostics.push({
			code: "model_runtime.reasoning_effort_invalid",
			message: `${path} must be one of: ${MODEL_REASONING_EFFORTS.join(", ")}.`,
			path,
		});
		return undefined;
	}
	return value as ModelReasoningEffort;
}

function resolveProviderAuthSource(
	value: unknown,
	providerId: ModelProviderId,
	diagnostics: ConfigDiagnostic[],
): ModelProviderAuthSource {
	if (value === undefined) return "api_key_env";
	if (
		value !== "api_key" &&
		value !== "api_key_env" &&
		value !== "codex_chatgpt" &&
		value !== "claude_oauth" &&
		value !== "unavailable"
	) {
		diagnostics.push({
			code: "model_runtime.auth_source_invalid",
			message: `models.providers.${providerId}.auth_source must be one of: api_key, api_key_env, codex_chatgpt, claude_oauth, unavailable.`,
			path: `models.providers.${providerId}.auth_source`,
		});
		return "api_key_env";
	}
	if (value === "unavailable" && providerId !== "openai" && providerId !== "anthropic") {
		diagnostics.push({
			code: "model_runtime.auth_source_provider_invalid",
			message: "Unavailable auth_source is only supported for built-in openai and anthropic providers.",
			path: `models.providers.${providerId}.auth_source`,
		});
		return "api_key_env";
	}
	if (value === "codex_chatgpt" && providerId !== "openai") {
		diagnostics.push({
			code: "model_runtime.auth_source_provider_invalid",
			message: "Local Codex OAuth can only be used with the openai provider.",
			path: `models.providers.${providerId}.auth_source`,
		});
	}
	if (value === "claude_oauth" && providerId !== "anthropic") {
		diagnostics.push({
			code: "model_runtime.auth_source_provider_invalid",
			message: "Local Claude OAuth can only be used with the anthropic provider.",
			path: `models.providers.${providerId}.auth_source`,
		});
	}
	return value;
}

function resolveProviderPricing(
	value: unknown,
	path: string,
	diagnostics: ConfigDiagnostic[],
): ResolvedModelProviderPricingConfig | undefined {
	if (value === undefined) return undefined;
	if (!isConfigRecord(value)) {
		diagnostics.push({
			code: "model_runtime.pricing_invalid",
			message: `${path} must be an object.`,
			path,
		});
		return undefined;
	}
	for (const field of Object.keys(value)) {
		if (
			field !== "currency" &&
			field !== "input_per_million_tokens" &&
			field !== "cached_input_per_million_tokens" &&
			field !== "output_per_million_tokens"
		) {
			diagnostics.push({
				code: "model_runtime.pricing_field_unsupported",
				message: `Unsupported model pricing config field: ${field}`,
				path: `${path}.${field}`,
			});
		}
	}
	const currency =
		optionalNonEmptyString(value.currency, `${path}.currency`, diagnostics) ??
		"USD";
	const pricing: ResolvedModelProviderPricingConfig = { currency };
	const inputPerMillionTokens = optionalNonNegativeNumber(
		value.input_per_million_tokens,
		`${path}.input_per_million_tokens`,
		diagnostics,
	);
	if (inputPerMillionTokens !== undefined) {
		pricing.inputPerMillionTokens = inputPerMillionTokens;
	}
	const cachedInputPerMillionTokens = optionalNonNegativeNumber(
		value.cached_input_per_million_tokens,
		`${path}.cached_input_per_million_tokens`,
		diagnostics,
	);
	if (cachedInputPerMillionTokens !== undefined) {
		pricing.cachedInputPerMillionTokens = cachedInputPerMillionTokens;
	}
	const outputPerMillionTokens = optionalNonNegativeNumber(
		value.output_per_million_tokens,
		`${path}.output_per_million_tokens`,
		diagnostics,
	);
	if (outputPerMillionTokens !== undefined) {
		pricing.outputPerMillionTokens = outputPerMillionTokens;
	}
	return pricing;
}

function resolveCustomProviders(
	raw: unknown,
	providers: Partial<Record<ModelProviderId, ResolvedModelProviderConfig>>,
	proxyMap: ReadonlyMap<string, ResolvedModelProxyConfig>,
	defaultProxyId: string | undefined,
	diagnostics: ConfigDiagnostic[],
): ResolvedCustomProviderConfig[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		diagnostics.push({
			code: "model_runtime.custom_providers_invalid",
			message: "models.custom_providers must be an array.",
			path: "models.custom_providers",
		});
		return [];
	}
	const resolved: ResolvedCustomProviderConfig[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i += 1) {
		const item = raw[i];
		const path = `models.custom_providers[${i}]`;
		if (!isConfigRecord(item)) {
			diagnostics.push({
				code: "model_runtime.custom_provider_invalid",
				message: `${path} must be an object.`,
				path,
			});
			continue;
		}
		const id = optionalNonEmptyString(item.id, `${path}.id`, diagnostics)?.trim();
		if (!id) continue;
		if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) || (PROVIDER_IDS as readonly string[]).includes(id)) {
			diagnostics.push({
				code: "model_runtime.custom_provider_id_invalid",
				message: `${path}.id must be a unique slug (letters, digits, ., _, -) and not a built-in provider id.`,
				path: `${path}.id`,
			});
			continue;
		}
		if (seen.has(id)) {
			diagnostics.push({
				code: "model_runtime.custom_provider_duplicate",
				message: `Duplicate custom provider id: ${id}`,
				path: `${path}.id`,
			});
			continue;
		}
		seen.add(id);
		const protocolRaw = item.protocol ?? "openai_responses";
		const protocol: CustomProviderProtocol =
			protocolRaw === "anthropic_messages" ? "anthropic_messages" : "openai_responses";
		if (protocolRaw !== "openai_responses" && protocolRaw !== "anthropic_messages") {
			diagnostics.push({
				code: "model_runtime.custom_provider_protocol_invalid",
				message: `${path}.protocol must be openai_responses or anthropic_messages.`,
				path: `${path}.protocol`,
			});
			continue;
		}
		const baseUrl = resolveProviderBaseUrl(item.base_url, `${path}.base_url`, diagnostics);
		if (!baseUrl) {
			if (item.base_url === undefined) {
				diagnostics.push({
					code: "model_runtime.base_url_invalid",
					message: `${path}.base_url is required.`,
					path: `${path}.base_url`,
				});
			}
			continue;
		}
		const authSource: "api_key" | "api_key_env" =
			item.auth_source === "api_key" ? "api_key" : "api_key_env";
		const apiKey = optionalNonEmptyString(item.api_key, `${path}.api_key`, diagnostics);
		const explicitApiKeyEnv = optionalNonEmptyString(
			item.api_key_env,
			`${path}.api_key_env`,
			diagnostics,
		);
		// Custom providers must never implicitly inherit OPENAI_API_KEY / ANTHROPIC_API_KEY.
		const apiKeyEnv = authSource === "api_key" ? "" : (explicitApiKeyEnv ?? "");
		const label =
			optionalNonEmptyString(item.label, `${path}.label`, diagnostics) ?? id;
		const defaultModelId = optionalNonEmptyString(
			item.default_model_id,
			`${path}.default_model_id`,
			diagnostics,
		);
		const proxyId = resolveProxyReference(
			item.proxy_id,
			`${path}.proxy_id`,
			proxyMap,
			diagnostics,
		);
		const effectiveProxy = resolveEffectiveProxy(proxyId, defaultProxyId, proxyMap);
		const entry: ResolvedCustomProviderConfig = {
			id,
			label,
			protocol,
			baseUrl,
			authSource,
			...(apiKey ? { apiKey } : {}),
			apiKeyEnv,
			...(defaultModelId ? { defaultModelId } : {}),
			...(proxyId ? { proxyId } : {}),
			effectiveProxy,
		};
		resolved.push(entry);
		providers[id] = {
			providerId: id,
			label,
			protocol,
			isCustom: true,
			modelId: defaultModelId ?? "",
			baseUrl,
			apiKeyEnv,
			...(apiKey ? { apiKey } : {}),
			authSource,
			...(proxyId ? { proxyId } : {}),
			effectiveProxy,
		};
	}
	return resolved;
}

function parseResolvedProxyEntry(
	rawUrl: string,
): { protocol: ModelProxyProtocol; url: string; host: string; port: number } | undefined {
	const trimmed = rawUrl.trim();
	if (!isSafeProxyUrl(trimmed)) return undefined;
	const normalized = normalizeProxyUrl(trimmed);
	const parsed = new URL(normalized);
	const protocol = parsed.protocol.slice(0, -1) as ModelProxyProtocol;
	const rawHost = parsed.hostname;
	const host =
		rawHost.startsWith("[") && rawHost.endsWith("]")
			? rawHost.slice(1, -1)
			: rawHost;
	const port = parsed.port
		? Number(parsed.port)
		: defaultPortForProxyProtocol(parsed.protocol);
	return { protocol, url: normalized, host, port };
}

function validateSocks5Credentials(
	protocol: ModelProxyProtocol,
	username: string | undefined,
	password: string | undefined,
	path: string,
	diagnostics: ConfigDiagnostic[],
): boolean {
	if (protocol !== "socks5" && protocol !== "socks5h") return true;
	const hasUser = Boolean(username && username.length > 0);
	const hasPass = Boolean(password && password.length > 0);
	if (!hasUser && !hasPass) return true;
	if (!hasUser || !hasPass) {
		diagnostics.push({
			code: "model_runtime.proxy_auth_invalid",
			message: `${path} requires both username and password when SOCKS5 authentication is enabled.`,
			path,
		});
		return false;
	}
	const userBytes = Buffer.byteLength(username as string, "utf8");
	const passBytes = Buffer.byteLength(password as string, "utf8");
	if (userBytes > 255 || passBytes > 255) {
		diagnostics.push({
			code: "model_runtime.proxy_auth_invalid",
			message: `${path} SOCKS5 username and password must each be at most 255 UTF-8 bytes.`,
			path,
		});
		return false;
	}
	return true;
}

function resolveModelProxies(
	raw: unknown,
	diagnostics: ConfigDiagnostic[],
): ResolvedModelProxyConfig[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		diagnostics.push({
			code: "model_runtime.proxies_invalid",
			message: "models.proxies must be an array.",
			path: "models.proxies",
		});
		return [];
	}
	const resolved: ResolvedModelProxyConfig[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i += 1) {
		const item = raw[i];
		const path = `models.proxies[${i}]`;
		if (!isConfigRecord(item)) {
			diagnostics.push({
				code: "model_runtime.proxy_invalid",
				message: `${path} must be an object.`,
				path,
			});
			continue;
		}
		for (const field of Object.keys(item)) {
			if (
				field !== "id" &&
				field !== "label" &&
				field !== "url" &&
				field !== "username" &&
				field !== "password"
			) {
				diagnostics.push({
					code: "model_runtime.proxy_field_unsupported",
					message: `Unsupported proxy config field: ${field}`,
					path: `${path}.${field}`,
				});
			}
		}
		const id = optionalNonEmptyString(item.id, `${path}.id`, diagnostics)?.trim();
		if (!id) {
			if (item.id === undefined) {
				diagnostics.push({
					code: "model_runtime.proxy_id_invalid",
					message: `${path}.id is required.`,
					path: `${path}.id`,
				});
			}
			continue;
		}
		if (!isValidModelProxyId(id)) {
			diagnostics.push({
				code: "model_runtime.proxy_id_invalid",
				message: `${path}.id must be a unique slug (letters, digits, ., _, -) and must not be reserved (such as '${MODEL_PROXY_DIRECT}', 'constructor', 'prototype', or '__proto__').`,
				path: `${path}.id`,
			});
			continue;
		}
		if (seen.has(id)) {
			diagnostics.push({
				code: "model_runtime.proxy_duplicate",
				message: `Duplicate proxy id: ${id}`,
				path: `${path}.id`,
			});
			continue;
		}
		seen.add(id);
		const urlRaw = optionalNonEmptyString(item.url, `${path}.url`, diagnostics);
		const parsedUrl = urlRaw ? parseResolvedProxyEntry(urlRaw) : undefined;
		if (!parsedUrl) {
			diagnostics.push({
				code: "model_runtime.proxy_url_invalid",
				message: `${path}.url must be a valid http, https, socks5, or socks5h proxy URL without embedded credentials or path.`,
				path: `${path}.url`,
			});
			continue;
		}
		const label =
			optionalNonEmptyString(item.label, `${path}.label`, diagnostics) ?? id;
		const username = optionalNonEmptyString(
			item.username,
			`${path}.username`,
			diagnostics,
		);
		let password: string | undefined;
		if (item.password !== undefined) {
			if (typeof item.password !== "string" || /[\0\r\n]/u.test(item.password)) {
				diagnostics.push({
					code: "model_runtime.proxy_password_invalid",
					message: `${path}.password must be a valid string without control characters.`,
					path: `${path}.password`,
				});
			} else if (item.password.length > 0) {
				password = item.password;
			}
		}
		if (username && /[\0\r\n]/u.test(username)) {
			diagnostics.push({
				code: "model_runtime.proxy_username_invalid",
				message: `${path}.username must not contain control characters.`,
				path: `${path}.username`,
			});
			continue;
		}
		if (
			!validateSocks5Credentials(
				parsedUrl.protocol,
				username,
				password,
				path,
				diagnostics,
			)
		) {
			continue;
		}
		resolved.push({
			id,
			label,
			protocol: parsedUrl.protocol,
			url: parsedUrl.url,
			host: parsedUrl.host,
			port: parsedUrl.port,
			...(username ? { username } : {}),
			...(password ? { password } : {}),
		});
	}
	return resolved;
}

function resolveProxyReference(
	raw: unknown,
	path: string,
	proxyMap: ReadonlyMap<string, ResolvedModelProxyConfig>,
	diagnostics: ConfigDiagnostic[],
): string | undefined {
	if (raw === undefined) return undefined;
	const value = optionalNonEmptyString(raw, path, diagnostics)?.trim();
	if (!value) return undefined;
	if (value === MODEL_PROXY_DIRECT) return MODEL_PROXY_DIRECT;
	if (!proxyMap.has(value)) {
		diagnostics.push({
			code: "model_runtime.proxy_unknown",
			message: `Unknown proxy id '${value}' at ${path}.`,
			path,
		});
		return undefined;
	}
	return value;
}

function resolveEffectiveProxy(
	providerProxyId: string | undefined,
	defaultProxyId: string | undefined,
	proxyMap: ReadonlyMap<string, ResolvedModelProxyConfig>,
): ResolvedEffectiveModelProxy {
	const selectedId = providerProxyId ?? defaultProxyId;
	if (!selectedId) return { mode: "system" };
	if (selectedId === MODEL_PROXY_DIRECT) return { mode: "direct" };
	const proxy = proxyMap.get(selectedId);
	return proxy ? { mode: "proxy", proxy } : { mode: "system" };
}

export type ResolvedEffectiveModelProxyResult =
	| { ok: true; proxy: ResolvedEffectiveModelProxy }
	| { ok: false; diagnostics: ConfigDiagnostic[] };

/**
 * Strictly resolves the effective proxy for a provider from the Global models
 * configuration. Returns `{ ok: false, diagnostics }` whenever proxy profiles
 * or references are invalid instead of silently falling back to system routing.
 */
export function resolveEffectiveModelProxyForProviderStrict(
	modelsRaw: unknown,
	providerId: string,
): ResolvedEffectiveModelProxyResult {
	if (modelsRaw === undefined) {
		return { ok: true, proxy: { mode: "system" } };
	}
	if (!isConfigRecord(modelsRaw)) {
		return {
			ok: false,
			diagnostics: [
				{
					code: "model_runtime.models_invalid",
					message: "models configuration must be an object.",
					path: "models",
				},
			],
		};
	}
	const diagnostics: ConfigDiagnostic[] = [];
	const proxies = resolveModelProxies(modelsRaw.proxies, diagnostics);
	const proxyMap = new Map(proxies.map((proxy) => [proxy.id, proxy]));
	const defaultProxyId = resolveProxyReference(
		modelsRaw.default_proxy_id,
		"models.default_proxy_id",
		proxyMap,
		diagnostics,
	);
	let providerProxyId: string | undefined;
	if (modelsRaw.providers !== undefined && !isConfigRecord(modelsRaw.providers)) {
		diagnostics.push({
			code: "model_runtime.providers_invalid",
			message: "models.providers must be an object.",
			path: "models.providers",
		});
	} else if (isConfigRecord(modelsRaw.providers)) {
		const providerEntry = modelsRaw.providers[providerId];
		if (providerEntry !== undefined && !isConfigRecord(providerEntry)) {
			diagnostics.push({
				code: "model_runtime.provider_invalid",
				message: `models.providers.${providerId} must be an object.`,
				path: `models.providers.${providerId}`,
			});
		} else if (isConfigRecord(providerEntry)) {
			providerProxyId = resolveProxyReference(
				providerEntry.proxy_id,
				`models.providers.${providerId}.proxy_id`,
				proxyMap,
				diagnostics,
			);
		}
	}
	if (providerProxyId === undefined && Array.isArray(modelsRaw.custom_providers)) {
		const match = modelsRaw.custom_providers.find(
			(item): item is Record<string, unknown> =>
				isConfigRecord(item) && typeof item.id === "string" && item.id.trim() === providerId,
		);
		if (match) {
			providerProxyId = resolveProxyReference(
				match.proxy_id,
				`models.custom_providers[${providerId}].proxy_id`,
				proxyMap,
				diagnostics,
			);
		}
	}
	if (diagnostics.length > 0) {
		return { ok: false, diagnostics };
	}
	return {
		ok: true,
		proxy: resolveEffectiveProxy(providerProxyId, defaultProxyId, proxyMap),
	};
}

/**
 * Resolves the effective proxy for any provider directly from raw/layered config,
 * including built-in providers (such as anthropic via Claude OAuth) whose model_id
 * has not been explicitly authored yet.
 */
export function resolveEffectiveModelProxyForProvider(
	modelsRaw: unknown,
	providerId: string,
): ResolvedEffectiveModelProxy {
	const result = resolveEffectiveModelProxyForProviderStrict(modelsRaw, providerId);
	return result.ok ? result.proxy : { mode: "system" };
}

function resolveAliases(
	raw: unknown,
	providers: Partial<Record<ModelProviderId, ResolvedModelProviderConfig>>,
	diagnostics: ConfigDiagnostic[],
): ResolvedModelAliasConfig[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		diagnostics.push({
			code: "model_runtime.aliases_invalid",
			message: "models.aliases must be an array.",
			path: "models.aliases",
		});
		return [];
	}
	const resolved: ResolvedModelAliasConfig[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i += 1) {
		const item = raw[i];
		const path = `models.aliases[${i}]`;
		if (!isConfigRecord(item)) continue;
		const name = optionalNonEmptyString(item.name, `${path}.name`, diagnostics)?.trim();
		const providerId = optionalNonEmptyString(item.provider_id, `${path}.provider_id`, diagnostics)?.trim();
		const modelId = optionalNonEmptyString(item.model_id, `${path}.model_id`, diagnostics)?.trim();
		if (!name || !providerId || !modelId || seen.has(name)) continue;
		seen.add(name);
		if (!providers[providerId]) {
			// Keep alias valid even if provider is not configured yet in this scope
		}
		resolved.push({
			name,
			providerId,
			modelId,
		});
	}
	return resolved;
}

function resolveSelections(input: {
	input: AuthoredModelRuntimeConfig | undefined;
	providers: Partial<Record<ModelProviderId, ResolvedModelProviderConfig>>;
	customIds: ReadonlySet<string>;
	defaultProviderId: ModelProviderId | undefined;
	defaultModelId: string;
	diagnostics: ConfigDiagnostic[];
}): Record<ModelRuntimeSlot, ResolvedModelRuntimeSelection> | undefined {
	const entries = MODEL_RUNTIME_SLOTS.map((slot) => {
		const selection = resolveSelection({
			slot,
			selection: input.input?.[slot],
			providers: input.providers,
			customIds: input.customIds,
			defaultProviderId: input.defaultProviderId,
			defaultModelId: input.defaultModelId,
			diagnostics: input.diagnostics,
		});
		return selection ? [slot, selection] : undefined;
	});
	if (entries.some((entry) => entry === undefined)) return undefined;
	return Object.fromEntries(
		entries as [ModelRuntimeSlot, ResolvedModelRuntimeSelection][],
	) as Record<ModelRuntimeSlot, ResolvedModelRuntimeSelection>;
}

function resolveSelection(input: {
	slot: ModelRuntimeSlot;
	selection: AuthoredModelRuntimeSelection | undefined;
	providers: Partial<Record<ModelProviderId, ResolvedModelProviderConfig>>;
	customIds: ReadonlySet<string>;
	defaultProviderId: ModelProviderId | undefined;
	defaultModelId: string;
	diagnostics: ConfigDiagnostic[];
	pathOverride?: string;
}): ResolvedModelRuntimeSelection | undefined {
	const path = input.pathOverride ?? `models.${input.slot}`;
	const selection = input.selection;
	if (selection !== undefined && !isConfigRecord(selection)) {
		input.diagnostics.push({
			code: "model_runtime.selection_invalid",
			message: `${path} must be an object.`,
			path,
		});
		return undefined;
	}
	for (const key of Object.keys(selection ?? {})) {
		if (
			key !== "provider_id" &&
			key !== "model_id" &&
			key !== "reasoning_effort"
		) {
			input.diagnostics.push({
				code: "model_runtime.selection_unknown_field",
				message: `Unknown ${input.slot} model selection field: ${key}`,
				path: `${path}.${key}`,
			});
		}
	}
	const providerId = resolveProviderId(
		selection?.provider_id ?? input.defaultProviderId,
		`${path}.provider_id`,
		input.diagnostics,
		"model_runtime.selection_provider_unknown",
		input.customIds,
	);
	if (!providerId) return undefined;
	const provider = input.providers[providerId];
	if (!provider) {
		input.diagnostics.push({
			code: "model_runtime.selection_provider_missing",
			message: `${input.slot} selected unconfigured provider: ${providerId}`,
			path: `models.providers.${providerId}`,
		});
		return undefined;
	}
	const modelId =
		optionalNonEmptyString(
			selection?.model_id,
			`${path}.model_id`,
			input.diagnostics,
		) ??
		(providerId === input.defaultProviderId
			? input.defaultModelId || provider.modelId
			: provider.modelId);
	if (!modelId) return undefined;
	const reasoningEffort = resolveProviderReasoningEffort(
		selection?.reasoning_effort,
		providerId,
		input.diagnostics,
		`${path}.reasoning_effort`,
		provider.protocol,
	);
	return {
		...(reasoningEffort ? { reasoningEffort } : {}),
		slot: input.slot,
		providerId,
		modelId,
		model: {
			provider_id: providerId,
			model_id: modelId,
		},
	};
}

function resolveRetry(
	value: AuthoredModelRuntimeConfig["retry"] | undefined,
	diagnostics: ConfigDiagnostic[],
): ResolvedModelRuntimeRetryConfig | undefined {
	if (value === undefined) return { policy: {} };
	if (!isConfigRecord(value)) {
		diagnostics.push({
			code: "model_runtime.retry_invalid",
			message: "models.retry must be an object.",
			path: "models.retry",
		});
		return undefined;
	}
	for (const key of Object.keys(value)) {
		if (
			key !== "enabled" &&
			key !== "max_attempts" &&
			key !== "base_delay_ms" &&
			key !== "max_delay_ms"
		) {
			diagnostics.push({
				code: "model_runtime.retry_unknown_field",
				message: `Unknown model retry config field: ${key}`,
				path: `models.retry.${key}`,
			});
		}
	}
	const enabled =
		optionalBoolean(value.enabled, "models.retry.enabled", diagnostics, "model_runtime.boolean_invalid") ??
		true;
	const maxAttempts = optionalPositiveInteger(
		value.max_attempts,
		"models.retry.max_attempts",
		diagnostics,
	);
	const baseDelayMs = optionalPositiveInteger(
		value.base_delay_ms,
		"models.retry.base_delay_ms",
		diagnostics,
	);
	const maxDelayMs = optionalPositiveInteger(
		value.max_delay_ms,
		"models.retry.max_delay_ms",
		diagnostics,
	);
	if (!enabled) return { policy: { max_attempts: 1 } };

	const policy: ResolvedModelRuntimeRetryPolicy = {};
	if (maxAttempts !== undefined) policy.max_attempts = maxAttempts;
	if (baseDelayMs !== undefined) policy.base_delay_ms = baseDelayMs;
	if (maxDelayMs !== undefined) policy.max_delay_ms = maxDelayMs;
	return { policy };
}

function resolveDebug(
	value: AuthoredModelRuntimeConfig["debug"] | undefined,
	diagnostics: ConfigDiagnostic[],
): ResolvedModelRuntimeConfig["debug"] {
	if (value !== undefined && !isConfigRecord(value)) {
		diagnostics.push({
			code: "model_runtime.debug_invalid",
			message: "models.debug must be an object.",
			path: "models.debug",
		});
		return { persistRawModelPayloads: false };
	}
	for (const key of Object.keys(value ?? {})) {
		if (key !== "persist_raw_model_payloads") {
			diagnostics.push({
				code: "model_runtime.debug_unknown_field",
				message: `Unknown model debug config field: ${key}`,
				path: `models.debug.${key}`,
			});
		}
	}
	const persistRawModelPayloads = optionalBoolean(
		value?.persist_raw_model_payloads,
		"models.debug.persist_raw_model_payloads",
		diagnostics,
		"model_runtime.boolean_invalid",
	);
	return {
		persistRawModelPayloads: persistRawModelPayloads ?? false,
	};
}

function resolveProviderId(
	value: unknown,
	path: string,
	diagnostics: ConfigDiagnostic[],
	code: string,
	customIds?: ReadonlySet<string>,
): ModelProviderId | undefined {
	if (
		typeof value !== "string" ||
		(!isModelProviderId(value) && !customIds?.has(value))
	) {
		diagnostics.push({
			code,
			message: `${path} must be one of: ${[...PROVIDER_IDS, ...(customIds ? Array.from(customIds) : [])].join(", ")}.`,
			path,
		});
		return undefined;
	}
	return value;
}

function optionalNonEmptyString(
	value: unknown,
	path: string,
	diagnostics: ConfigDiagnostic[],
): string | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "string" ||
		value.trim() === "" ||
		/[\0\r\n]/u.test(value)
	) {
		diagnostics.push({
			code: "model_runtime.string_invalid",
			message: `${path} must be a valid single-line non-empty string.`,
			path,
		});
		return undefined;
	}
	return value;
}

function optionalPositiveInteger(
	value: unknown,
	path: string,
	diagnostics: ConfigDiagnostic[],
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		diagnostics.push({
			code: "model_runtime.positive_integer_invalid",
			message: `${path} must be a positive integer.`,
			path,
		});
		return undefined;
	}
	return value;
}

function optionalNonNegativeNumber(
	value: unknown,
	path: string,
	diagnostics: ConfigDiagnostic[],
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		diagnostics.push({
			code: "model_runtime.number_invalid",
			message: `${path} must be a non-negative number.`,
			path,
		});
		return undefined;
	}
	return value;
}

function defaultApiKeyEnv(providerId: ModelProviderId): string {
	if (providerId === "anthropic") return "ANTHROPIC_API_KEY";
	if (providerId === "openai") return "OPENAI_API_KEY";
	return "";
}

function isModelProviderId(value: string): value is ModelProviderId {
	return (PROVIDER_IDS as readonly string[]).includes(value);
}
