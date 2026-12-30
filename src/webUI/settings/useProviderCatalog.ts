import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type {
	ProviderCatalogEntryDTO,
	ProviderCatalogModelDTO,
	SettingsReadDTO,
} from "../../server";
import type { ModelAliasOption } from "./modelSelector";
import { readSettings, settingsQueryKey } from "./settingsClient";

function parseAliasesFromSettings(data: SettingsReadDTO | undefined): readonly ModelAliasOption[] {
	const raw = data?.fields.find((field) => field.key === "models.aliases")?.effective_value;
	if (typeof raw !== "string" || !raw.trim()) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is ModelAliasOption =>
				Boolean(item) &&
				typeof item === "object" &&
				typeof item.name === "string" &&
				item.name.trim().length > 0 &&
				typeof item.provider_id === "string" &&
				typeof item.model_id === "string",
		);
	} catch {
		return [];
	}
}

export function useProviderCatalogState(enabled = true): {
	catalog: Record<string, ProviderCatalogEntryDTO>;
	providers: readonly ProviderCatalogEntryDTO[];
	aliases: readonly ModelAliasOption[];
} {
	const query = useQuery({
		queryKey: settingsQueryKey,
		queryFn: ({ signal }) => readSettings(signal),
		enabled,
		staleTime: 60_000,
		retry: false,
	});
	return useMemo(() => {
		const catalog = query.data?.provider_catalog ?? {};
		const providers = Object.values(catalog);
		const aliases = parseAliasesFromSettings(query.data);
		return { catalog, providers, aliases };
	}, [query.data]);
}

export function useProviderCatalogModels(
	providerId: string | null | undefined,
	enabled = true,
): readonly ProviderCatalogModelDTO[] | undefined {
	const { catalog } = useProviderCatalogState(enabled && Boolean(providerId));
	if (!providerId) return undefined;
	const models = catalog[providerId]?.models;
	return models && models.length > 0 ? models : undefined;
}

const EMPTY_SUBSCRIBE = () => () => {};

/** Reads any configured alias for (providerId, modelId) from the shared /settings cache without requiring a QueryClientProvider. */
export function useModelAlias(
	providerId: string | null | undefined,
	modelId: string | null | undefined,
): string | undefined {
	const queryClient = useContext(QueryClientContext);
	useEffect(() => {
		if (!queryClient || !providerId || !modelId) return;
		if (queryClient.getQueryData(settingsQueryKey) !== undefined) return;
		void queryClient
			.ensureQueryData({
				queryKey: settingsQueryKey,
				queryFn: ({ signal }) => readSettings(signal),
				staleTime: 60_000,
			})
			.catch(() => {});
	}, [queryClient, providerId, modelId]);
	const settings = useSyncExternalStore(
		useMemo(
			() =>
				queryClient
					? (listener: () => void) => queryClient.getQueryCache().subscribe(listener)
					: EMPTY_SUBSCRIBE,
			[queryClient],
		),
		() => queryClient?.getQueryData<SettingsReadDTO>(settingsQueryKey),
		() => undefined,
	);
	if (!providerId || !modelId || !settings) return undefined;
	const match = parseAliasesFromSettings(settings).find(
		(entry) => entry.provider_id === providerId && entry.model_id === modelId,
	);
	return match?.name.trim() || undefined;
}
