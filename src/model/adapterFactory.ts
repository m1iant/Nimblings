import type { ResolvedModelRuntimeConfig } from "../config";
import { HttpModelProviderAdapter } from "./providers/http/httpProviderAdapter";
import type {
	ModelProviderClock,
	ModelProviderEnvReader,
	ModelProviderFetch,
	RealModelProviderAuthSource,
	RealModelProviderFamily,
} from "./providers/http/httpProviderAdapter";
import { fatalAdapterError } from "./errors";
import type {
	ModelError,
} from "./response";
import type {
	ModelProviderAdapter,
} from "./providers/adapter";
import type {
	ModelProviderRef,
} from "../modelContext";

export type RuntimeModelAdapterFactoryInput = {
	runtimeConfig?: ResolvedModelRuntimeConfig;
	adapters?: readonly ModelProviderAdapter[];
	liveProviderCalls?: boolean;
	readEnv?: ModelProviderEnvReader;
	fetch?: ModelProviderFetch;
	now?: ModelProviderClock;
	baseUrl?: string;
	authSources?: Partial<
		Record<RealModelProviderFamily, RealModelProviderAuthSource>
	>;
};

export type ModelProviderAdapterSelection =
	| { ok: true; adapter: ModelProviderAdapter }
	| { ok: false; error: ModelError };

const REAL_PROVIDER_IDS = ["openai", "anthropic"] as const;

export function createRuntimeModelProviderAdapters(
	input: RuntimeModelAdapterFactoryInput,
): ModelProviderAdapter[] {
	const adapters: ModelProviderAdapter[] = [];
	for (const providerId of REAL_PROVIDER_IDS) {
		const provider = input.runtimeConfig?.providers[providerId];
		if (!provider) continue;
		adapters.push(
			new HttpModelProviderAdapter({
				provider_id: providerId,
				api_key_env: provider.apiKeyEnv,
				liveProviderCalls: input.liveProviderCalls,
				readEnv: input.readEnv,
				fetch: input.fetch,
				now: input.now,
				baseUrl: input.baseUrl,
				defaultReasoningEffort: provider.reasoningEffort,
				authSource:
					input.authSources?.[providerId] ??
					(provider.authSource === "codex_chatgpt"
						? { type: "codex_chatgpt" }
						: {
								type: "api_key_env",
								api_key_env: provider.apiKeyEnv,
								api_key: provider.apiKey,
							}),
				usageCostRates: provider.pricing,
			}),
		);
	}
	adapters.push(...(input.adapters ?? []));
	return adapters;
}

export function selectModelProviderAdapter(
	adapters: Iterable<ModelProviderAdapter>,
	selection: ModelProviderRef,
): ModelProviderAdapterSelection {
	const ordered = Array.from(adapters);
	for (let index = ordered.length - 1; index >= 0; index -= 1) {
		const adapter = ordered[index];
		if (adapter?.id === selection.provider_id) {
			return { ok: true, adapter };
		}
	}
	return {
		ok: false,
		error: fatalAdapterError(
			`No model provider adapter registered for ${selection.provider_id}.`,
			selection,
		),
	};
}
