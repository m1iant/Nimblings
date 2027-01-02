import { RefreshCw } from "lucide-react";
import type { ProviderCatalogEntryDTO } from "../../server";

function sourceLabel(entry?: ProviderCatalogEntryDTO): string {
	switch (entry?.catalog_source) {
		case "live":
			return "Live";
		case "memory_cache":
			return "Cached";
		case "local_cache":
			return "Local cache";
		case "preset":
			return "Presets";
		case "none":
			return entry.admitted === false ? "Not added" : "Empty";
		default:
			return "Presets";
	}
}

export function ProviderCatalogStatusRow(props: {
	entry?: ProviderCatalogEntryDTO;
	providerId: string;
	busy: boolean;
	refreshingProviderId?: string | null;
	hasUnsavedProxyOrProviderChanges?: boolean;
	onRefreshProvider?: (providerId: string) => void;
}) {
	const { entry } = props;
	const isRefreshing =
		props.refreshingProviderId === props.providerId ||
		props.refreshingProviderId === "__all__";
	const disabled =
		props.busy ||
		Boolean(props.refreshingProviderId) ||
		Boolean(props.hasUnsavedProxyOrProviderChanges) ||
		entry?.admitted === false;

	return (
		<div>
			<div className="mw-catalog-status-bar">
				<span className="mw-catalog-status-meta">
					<span>{entry?.models.length ?? 0} models</span>
					<span>·</span>
					<span>{sourceLabel(entry)}</span>
					{entry?.proxy_label ? (
						<>
							<span>·</span>
							<span>Proxy: {entry.proxy_label}</span>
						</>
					) : null}
				</span>
				{props.onRefreshProvider ? (
					<button
						type="button"
						className="mw-btn mw-btn-sm"
						aria-label={`Refresh ${entry?.label ?? props.providerId} models`}
						disabled={disabled}
						title={
							props.hasUnsavedProxyOrProviderChanges
								? "Save your proxy or provider changes before refreshing models"
								: entry?.admitted === false
									? "Add this provider first to refresh its models"
									: `Refresh ${entry?.label ?? props.providerId} models using saved settings`
						}
						onClick={() => props.onRefreshProvider?.(props.providerId)}
					>
						<RefreshCw size={12} className={isRefreshing ? "settings-spinner" : ""} />
						{isRefreshing ? "Refreshing…" : "Refresh"}
					</button>
				) : null}
			</div>
			{entry?.error ? (
				<div className="mw-catalog-error" role="alert">
					{entry.error}
				</div>
			) : null}
		</div>
	);
}
