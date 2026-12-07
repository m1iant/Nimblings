import { MODEL_REASONING_EFFORTS, type ModelReasoningEffort } from "../core";
import { type ModelLimitsOverrides, parseModelLimitsOverrides } from "../core";
import { isConfigRecord } from "./configFiles";
import { optionalBoolean } from "./configFieldReaders";
import type { ConfigDiagnostic } from "./configDiagnostic";

export const MODEL_RUNTIME_SLOTS = [
	"flow_runtime",
	"captain_graph_generator",
	"nimbling_agent",
] as const;

export type ModelRuntimeSlot = (typeof MODEL_RUNTIME_SLOTS)[number];

export type ModelProviderId = "openai" | "anthropic";

export type ModelProviderAuthSource =
	| "api_key"
	| "api_key_env"
	| "codex_chatgpt";

export type AuthoredModelProviderConfig = {
	model_id?: string;
	api_key_env?: string;
	api_key?: string;
	auth_source?: string;
	reasoning_effort?: string;
	pricing?: AuthoredModelProviderPricingConfig;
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
		[key: string]: unknown;
	};
	flow_runtime?: AuthoredModelRuntimeSelection;
	captain_graph_generator?: AuthoredModelRuntimeSelection;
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
	modelId: string;
	apiKeyEnv: string;
	apiKey?: string;
	authSource: ModelProviderAuthSource;
	reasoningEffort?: ModelReasoningEffort;
	pricing?: ResolvedModelProviderPricingConfig;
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

const PROVIDER_IDS = ["openai", "anthropic"] as const;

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
			key !== "flow_runtime" &&
			key !== "captain_graph_generator" &&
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
	const providers = resolveProviders(input?.providers, diagnostics);
	const defaultProviderId = resolveProviderId(
		input?.default_provider_id ?? "openai",
		"models.default_provider_id",
		diagnostics,
		"model_runtime.default_provider_unknown",
	);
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
		defaultProviderId,
		defaultModelId,
		diagnostics,
	});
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
				providerField !== "api_key_env" &&
				providerField !== "api_key" &&
				providerField !== "auth_source" &&
				providerField !== "reasoning_effort" &&
				providerField !== "pricing"
			) {
				diagnostics.push({
					code: "model_runtime.provider_field_unsupported",
					message: `Unsupported ${key} provider config field: ${providerField}`,
					path: `models.providers.${key}.${providerField}`,
				});
			}
		}
		const modelId = optionalNonEmptyString(
			value.model_id,
			`models.providers.${key}.model_id`,
			diagnostics,
		);
		if (!modelId) continue;
		const apiKeyEnv =
			optionalNonEmptyString(
				value.api_key_env,
				`models.providers.${key}.api_key_env`,
				diagnostics,
			) ?? defaultApiKeyEnv(key);
		const apiKey = optionalNonEmptyString(
			value.api_key,
			`models.providers.${key}.api_key`,
			diagnostics,
		);
		const authSource = resolveProviderAuthSource(
			value.auth_source,
			key,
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
		resolved[key] = {
			providerId: key,
			modelId,
			apiKeyEnv,
			...(apiKey ? { apiKey } : {}),
			authSource,
			...(reasoningEffort ? { reasoningEffort } : {}),
			...(pricing ? { pricing } : {}),
		};
	}
	return resolved;
}

function resolveProviderReasoningEffort(
	value: unknown,
	providerId: ModelProviderId,
	diagnostics: ConfigDiagnostic[],
	path = `models.providers.${providerId}.reasoning_effort`,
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
	if (providerId !== "openai") {
		diagnostics.push({
			code: "model_runtime.reasoning_effort_provider_invalid",
			message:
				"reasoning_effort is currently supported only for the openai provider.",
			path,
		});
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
		value !== "codex_chatgpt"
	) {
		diagnostics.push({
			code: "model_runtime.auth_source_invalid",
			message: `models.providers.${providerId}.auth_source must be one of: api_key, api_key_env, codex_chatgpt.`,
			path: `models.providers.${providerId}.auth_source`,
		});
		return "api_key_env";
	}
	if (value === "codex_chatgpt" && providerId !== "openai") {
		diagnostics.push({
			code: "model_runtime.auth_source_provider_invalid",
			message: "Codex ChatGPT auth can only be used with the openai provider.",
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

function resolveSelections(input: {
	input: AuthoredModelRuntimeConfig | undefined;
	providers: Partial<Record<ModelProviderId, ResolvedModelProviderConfig>>;
	defaultProviderId: ModelProviderId | undefined;
	defaultModelId: string;
	diagnostics: ConfigDiagnostic[];
}): Record<ModelRuntimeSlot, ResolvedModelRuntimeSelection> | undefined {
	const entries = MODEL_RUNTIME_SLOTS.map((slot) => {
		const selection = resolveSelection({
			slot,
			selection: input.input?.[slot],
			providers: input.providers,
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
	defaultProviderId: ModelProviderId | undefined;
	defaultModelId: string;
	diagnostics: ConfigDiagnostic[];
}): ResolvedModelRuntimeSelection | undefined {
	const path = `models.${input.slot}`;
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
): ModelProviderId | undefined {
	if (typeof value !== "string" || !isModelProviderId(value)) {
		diagnostics.push({
			code,
			message: `${path} must be one of: ${PROVIDER_IDS.join(", ")}.`,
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
	if (typeof value !== "string" || value.trim() === "") {
		diagnostics.push({
			code: "model_runtime.string_invalid",
			message: `${path} must be a non-empty string.`,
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
	return providerId === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
}

function isModelProviderId(value: string): value is ModelProviderId {
	return (PROVIDER_IDS as readonly string[]).includes(value);
}

