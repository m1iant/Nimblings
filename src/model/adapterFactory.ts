import { failedConfigurationEvent } from "./providers/http/streamEvents";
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

export function createRuntimeModelProviderAdapters(
	input: RuntimeModelAdapterFactoryInput,
): ModelProviderAdapter[] {
	const adapters: ModelProviderAdapter[] = [];
	const providers = input.runtimeConfig?.providers ?? {};
	for (const [providerId, provider] of Object.entries(providers)) {
		if (!provider) continue;
		if (provider.authSource === "unavailable") {
			const reason =
				provider.unavailableReason ??
				"Model provider is not enabled. Open Settings -> Setup Guide to add a provider.";
			adapters.push({
				id: providerId,
				capabilities: () => ({}),
				async *stream(request) {
					yield failedConfigurationEvent(request, reason);
				},
			});
			continue;
		}
		adapters.push(
			new HttpModelProviderAdapter({
				provider_id: providerId,
				protocol: provider.protocol,
				api_key_env: provider.apiKeyEnv,
				liveProviderCalls: input.liveProviderCalls,
				readEnv: input.readEnv,
				fetch: input.fetch,
				now: input.now,
				baseUrl: input.baseUrl ?? provider.baseUrl,
				defaultReasoningEffort: provider.reasoningEffort,
				authSource:
					input.authSources?.[providerId] ??
					(provider.authSource === "codex_chatgpt"
						? { type: "codex_chatgpt" }
						: provider.authSource === "claude_oauth"
							? { type: "claude_oauth" }
							: provider.authSource === "api_key"
								? {
										type: "api_key",
										api_key: provider.apiKey,
									}
								: {
										type: "api_key_env",
										api_key_env: provider.apiKeyEnv,
									}),
				usageCostRates: provider.pricing,
				effectiveProxy: provider.effectiveProxy,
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

export function createRoutingModelProviderAdapter(
	adapters: readonly ModelProviderAdapter[],
	fallback: ModelProviderAdapter,
): ModelProviderAdapter {
	const resolve = (selection: ModelProviderRef) => {
		const selected = selectModelProviderAdapter(adapters, selection);
		return selected.ok ? selected.adapter : undefined;
	};
	return {
		id: fallback.id,
		capabilities(selection) {
			return (resolve(selection) ?? fallback).capabilities(selection);
		},
		validateRequest(request, resolvedImages) {
			(resolve(request.model) ?? fallback).validateRequest?.(request, resolvedImages);
		},
		async *stream(input) {
			const selected = selectModelProviderAdapter(adapters, input.request.model);
			if (!selected.ok) {
				yield { kind: "failed", error: selected.error };
				return;
			}
			yield* selected.adapter.stream(input);
		},
	};
}
