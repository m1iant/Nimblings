import { Globe2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { MODEL_REASONING_EFFORTS, effortDisplayName } from "../../core";
import type {
	ProviderCatalogEntryDTO,
	SettingsFieldDTO,
	SettingsReadDTO,
	SettingsScope,
} from "../../server";
import { ModelSelector, type ModelAliasOption } from "./modelSelector";
import { ProviderCatalogStatusRow } from "./providerCatalogStatus";
import { fieldInput, type SettingDraft } from "./settingsDraft";

export type ModelsTab = "providers" | "global" | "project";

type ProxyProtocol = "http" | "https" | "socks5h" | "socks5";

type ModelProxyDraft = {
	id: string;
	previous_id?: string;
	label?: string;
	url: string;
	username?: string;
	password?: string;
	password_set?: boolean;
	clear_password?: boolean;
	malformed_reason?: string;
};

type CustomProviderDraft = {
	id: string;
	label?: string;
	protocol: "openai_responses" | "anthropic_messages";
	base_url: string;
	auth_source: "api_key" | "api_key_env";
	api_key?: string;
	api_key_set?: boolean;
	clear_api_key?: boolean;
	api_key_env?: string;
	proxy_id?: string;
};

type AliasDraft = {
	name: string;
	provider_id: string;
	model_id: string;
};

const PROXY_DIRECT_VALUE = "direct";
const PROXY_ID_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const RESERVED_PROXY_IDS = new Set([
	"direct",
	"__proto__",
	"constructor",
	"prototype",
	"tostring",
	"valueof",
	"hasownproperty",
]);

function isValidUiProxyId(raw: string): boolean {
	const trimmed = raw.trim();
	return (
		PROXY_ID_SLUG_RE.test(trimmed) &&
		!RESERVED_PROXY_IDS.has(trimmed.toLowerCase())
	);
}

function defaultProxyPort(protocol: ProxyProtocol): number {
	if (protocol === "https") return 443;
	if (protocol === "http") return 80;
	return 1080;
}

function normalizeUiProxyEndpoint(rawUrl: unknown): string {
	if (typeof rawUrl !== "string") return "";
	const trimmed = rawUrl.trim();
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		const scheme = parsed.protocol.slice(0, -1).toLowerCase();
		if (
			scheme !== "http" &&
			scheme !== "https" &&
			scheme !== "socks5" &&
			scheme !== "socks5h"
		) {
			return "";
		}
		if (!parsed.hostname || parsed.username || parsed.password) return "";
		if (
			(parsed.pathname && parsed.pathname !== "/") ||
			parsed.search ||
			parsed.hash
		) {
			return "";
		}
		const port = parsed.port
			? Number(parsed.port)
			: defaultProxyPort(scheme as ProxyProtocol);
		if (!Number.isInteger(port) || port < 1 || port > 65535) return "";
		return `${scheme}://${parsed.hostname.toLowerCase()}:${port}`;
	} catch {
		return "";
	}
}

function splitProxyUrl(rawUrl: unknown): { protocol: ProxyProtocol; authority: string } {
	if (typeof rawUrl !== "string") return { protocol: "http", authority: "" };
	const trimmed = rawUrl.trim();
	const match = /^(https?|socks5h?):\/\/(.*)$/i.exec(trimmed);
	if (match) {
		const scheme = match[1].toLowerCase() as ProxyProtocol;
		return { protocol: scheme, authority: match[2].replace(/\/+$/u, "") };
	}
	return { protocol: "http", authority: trimmed.replace(/\/+$/u, "") };
}

function composeProxyUrl(protocol: ProxyProtocol, rawAuthority: string): string {
	const trimmed = rawAuthority.trim();
	const explicit = /^(https?|socks5h?):\/\/(.*)$/i.exec(trimmed);
	if (explicit) {
		return `${explicit[1].toLowerCase()}://${explicit[2].replace(/\/+$/u, "")}`;
	}
	return `${protocol}://${trimmed.replace(/\/+$/u, "")}`;
}

function looksLikeCredentialedInput(raw: string): boolean {
	const withoutScheme = raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
	const authorityEnd = withoutScheme.search(/[/?#]/);
	const authority =
		authorityEnd >= 0 ? withoutScheme.slice(0, authorityEnd) : withoutScheme;
	return authority.includes("@");
}

function parsePastedProxyInput(
	protocol: ProxyProtocol,
	rawValue: string,
): { url?: string; username?: string; password?: string; error?: string } {
	const trimmed = rawValue.trim();
	const hasScheme = /^(https?|socks5h?):\/\//i.test(trimmed);
	const hasAt = looksLikeCredentialedInput(trimmed);
	if (hasAt) {
		const candidate = hasScheme ? trimmed : `${protocol}://${trimmed}`;
		try {
			const parsed = new URL(candidate);
			const scheme = parsed.protocol.slice(0, -1).toLowerCase();
			if (
				(scheme !== "http" &&
					scheme !== "https" &&
					scheme !== "socks5" &&
					scheme !== "socks5h") ||
				!parsed.hostname
			) {
				return {
					error:
						"Invalid credentialed proxy URL. Enter host:port and credentials separately.",
				};
			}
			if (
				(parsed.pathname && parsed.pathname !== "/") ||
				parsed.search ||
				parsed.hash
			) {
				return {
					error:
						"Proxy URL must not contain a path, query string, or fragment.",
				};
			}
			const username = parsed.username
				? decodeURIComponent(parsed.username)
				: undefined;
			const password = parsed.password
				? decodeURIComponent(parsed.password)
				: undefined;
			const hostPart = parsed.port
				? `${parsed.hostname}:${parsed.port}`
				: parsed.hostname;
			const resolvedUrl = `${scheme}://${hostPart}`;
			if (!normalizeUiProxyEndpoint(resolvedUrl)) {
				return {
					error:
						"Proxy URL must specify a valid host and port (1–65535).",
				};
			}
			return {
				url: resolvedUrl,
				...(username !== undefined ? { username } : {}),
				...(password !== undefined ? { password } : {}),
			};
		} catch {
			return {
				error:
					"Could not parse credentials from pasted URL. Enter host:port and credentials in their own fields.",
			};
		}
	}
	if (hasScheme) {
		try {
			const parsed = new URL(trimmed);
			if (
				(parsed.pathname && parsed.pathname !== "/") ||
				parsed.search ||
				parsed.hash
			) {
				return {
					error:
						"Proxy URL must not contain a path, query string, or fragment.",
				};
			}
		} catch {
			// Allow incomplete host:port while the user is still typing.
		}
	}
	return { url: composeProxyUrl(protocol, rawValue) };
}

function proxyProtocolLabel(protocol: ProxyProtocol): string {
	switch (protocol) {
		case "https":
			return "HTTPS TLS";
		case "socks5h":
			return "SOCKS5";
		case "socks5":
			return "SOCKS5 (local DNS)";
		default:
			return "HTTP/HTTPS";
	}
}

function safeValidatedHostPort(rawUrl: unknown): { protocol: ProxyProtocol; hostPort: string } {
	const { protocol } = splitProxyUrl(rawUrl);
	if (typeof rawUrl !== "string") return { protocol, hostPort: "" };
	try {
		const parsed = new URL(rawUrl.trim());
		const scheme = parsed.protocol.slice(0, -1).toLowerCase();
		if (
			(scheme === "http" ||
				scheme === "https" ||
				scheme === "socks5" ||
				scheme === "socks5h") &&
			parsed.hostname &&
			!parsed.username &&
			!parsed.password &&
			(!parsed.pathname || parsed.pathname === "/") &&
			!parsed.search &&
			!parsed.hash
		) {
			const hostPort = parsed.port
				? `${parsed.hostname}:${parsed.port}`
				: parsed.hostname;
			return { protocol: scheme as ProxyProtocol, hostPort };
		}
	} catch {
		// Never leak unvalidated strings (which might contain credentials) into option labels.
	}
	return { protocol, hostPort: "" };
}

function formatProxyOptionLabel(proxy: ModelProxyDraft): string {
	const { protocol, hostPort } = safeValidatedHostPort(proxy.url);
	const title =
		(typeof proxy.label === "string" && proxy.label.trim()) ||
		(typeof proxy.id === "string" && proxy.id.trim()) ||
		"Proxy";
	const detail = hostPort
		? `${proxyProtocolLabel(protocol)} · ${hostPort}`
		: proxyProtocolLabel(protocol);
	return `${title} (${detail})`;
}

function parseJsonArray<T>(raw: unknown): T[] {
	if (typeof raw !== "string" || !raw.trim()) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as T[]) : [];
	} catch {
		return [];
	}
}

function parseProxyDrafts(raw: unknown): ModelProxyDraft[] {
	const items = parseJsonArray<unknown>(raw);
	return items.map((entry) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return {
				id: "",
				url: "http://",
				malformed_reason: "Malformed proxy entry in config; edit or remove it.",
			};
		}
		const rec = entry as Record<string, unknown>;
		const idValid = typeof rec.id === "string";
		const urlValid = typeof rec.url === "string";
		const reasons: string[] = [];
		if (!idValid) reasons.push("missing or non-string proxy ID");
		if (!urlValid) reasons.push("missing or invalid proxy URL");
		return {
			id: idValid ? (rec.id as string) : "",
			...(typeof rec.previous_id === "string" && rec.previous_id.trim()
				? { previous_id: rec.previous_id.trim() }
				: {}),
			...(typeof rec.label === "string" ? { label: rec.label } : {}),
			url: urlValid ? (rec.url as string) : "http://",
			...(typeof rec.username === "string" ? { username: rec.username } : {}),
			...(typeof rec.password === "string" ? { password: rec.password } : {}),
			...(rec.password_set === true ? { password_set: true } : {}),
			...(rec.clear_password === true ? { clear_password: true } : {}),
			...(reasons.length > 0
				? { malformed_reason: `Malformed proxy entry (${reasons.join(", ")}); fix or remove it.` }
				: {}),
		};
	});
}

export function ModelsWorkbench(props: {
	tab: ModelsTab;
	data: SettingsReadDTO;
	globalDrafts: Record<string, SettingDraft>;
	projectDrafts: Record<string, SettingDraft>;
	busy: boolean;
	refreshingProviders: boolean;
	refreshingProviderId?: string | null;
	onChangeField: (targetScope: SettingsScope, key: string, draft: SettingDraft) => void;
	onRefreshProviders: (providerId?: string) => void;
}) {
	const fieldMap = new Map<string, SettingsFieldDTO>();
	for (const field of props.data.fields) fieldMap.set(field.key, field);

	const catalog: Record<string, ProviderCatalogEntryDTO> =
		props.data.provider_catalog ?? {};

	const readVal = (key: string, scope: SettingsScope): string => {
		const field = fieldMap.get(key);
		if (!field) return "";
		const draft =
			scope === "global" ? props.globalDrafts[key] : props.projectDrafts[key];
		const val = fieldInput(field, scope, draft);
		return val === null || val === undefined ? "" : String(val);
	};

	const customProviders = parseJsonArray<CustomProviderDraft>(
		readVal("models.custom_providers", "global"),
	);
	const persistedProxies = parseProxyDrafts(
		fieldMap.get("models.proxies")?.global_value ??
			fieldMap.get("models.proxies")?.effective_value,
	);
	const savedProxyEndpointById = new Map<string, string>();
	for (const saved of persistedProxies) {
		const id = saved.id.trim();
		const endpoint = normalizeUiProxyEndpoint(saved.url);
		if (id && endpoint) savedProxyEndpointById.set(id, endpoint);
	}
	const proxies = parseProxyDrafts(readVal("models.proxies", "global"));
	const globalRevision = props.data.scopes.global.revision;
	const hasProxiesDraft = props.globalDrafts["models.proxies"] !== undefined;
	const proxySyncKey = `${globalRevision}:${hasProxiesDraft ? "draft" : "saved"}`;
	const lastProxySyncKeyRef = useRef(proxySyncKey);
	const proxyRowKeySeqRef = useRef(0);
	const proxyRowKeysRef = useRef<string[]>([]);
	const committedProxyIdsRef = useRef<Map<string, string>>(new Map());
	const passwordBoundEndpointRef = useRef<Map<string, string>>(new Map());
	const [proxyRowErrors, setProxyRowErrors] = useState<Record<string, string>>({});

	// Reconcile per-row tracking cleanly whenever global revision advances or drafts are discarded.
	if (lastProxySyncKeyRef.current !== proxySyncKey) {
		lastProxySyncKeyRef.current = proxySyncKey;
		if (!hasProxiesDraft) {
			committedProxyIdsRef.current.clear();
			passwordBoundEndpointRef.current.clear();
		}
	}
	useEffect(() => {
		if (!hasProxiesDraft) {
			setProxyRowErrors((prev) => (Object.keys(prev).length === 0 ? prev : {}));
		}
	}, [hasProxiesDraft]);

	while (proxyRowKeysRef.current.length < proxies.length) {
		proxyRowKeySeqRef.current += 1;
		proxyRowKeysRef.current.push(`proxy-row-${proxyRowKeySeqRef.current}`);
	}
	if (proxyRowKeysRef.current.length > proxies.length) {
		const removedKeys = proxyRowKeysRef.current.splice(proxies.length);
		for (const key of removedKeys) {
			committedProxyIdsRef.current.delete(key);
			passwordBoundEndpointRef.current.delete(key);
		}
	}
	for (let i = 0; i < proxies.length; i += 1) {
		const rowKey = proxyRowKeysRef.current[i];
		const proxy = proxies[i];
		if (!rowKey || !proxy) continue;
		if (!committedProxyIdsRef.current.has(rowKey)) {
			const trimmed = proxy.id.trim();
			const isUniqueValid =
				isValidUiProxyId(trimmed) &&
				!proxies.some((other, otherIdx) => otherIdx !== i && other.id.trim() === trimmed);
			const initialId = isUniqueValid ? trimmed : (proxy.previous_id?.trim() ?? "");
			if (initialId) committedProxyIdsRef.current.set(rowKey, initialId);
		}
		if (!passwordBoundEndpointRef.current.has(rowKey) && proxy.password) {
			const ep = normalizeUiProxyEndpoint(proxy.url);
			if (ep) passwordBoundEndpointRef.current.set(rowKey, ep);
		}
	}

	const defaultProxyId = readVal("models.default_proxy_id", "global").trim();
	const aliases = parseJsonArray<AliasDraft>(readVal("models.aliases", "global"));

	const saveProxies = (next: ModelProxyDraft[]) => {
		const serialized = next.map(({ malformed_reason: _ignored, ...rest }) => rest);
		props.onChangeField("global", "models.proxies", {
			input: JSON.stringify(serialized),
		});
	};
	const setGlobalProxy = (proxyId: string) => {
		const trimmed = proxyId.trim();
		props.onChangeField(
			"global",
			"models.default_proxy_id",
			trimmed ? { input: trimmed } : { reset: true },
		);
	};
	const setBuiltinProviderProxy = (
		providerId: "openai" | "anthropic" | "gateway",
		proxyId: string,
	) => {
		const trimmed = proxyId.trim();
		props.onChangeField(
			"global",
			`models.providers.${providerId}.proxy_id`,
			trimmed ? { input: trimmed } : { reset: true },
		);
	};
	const saveCustomProviders = (next: CustomProviderDraft[]) => {
		props.onChangeField("global", "models.custom_providers", {
			input: JSON.stringify(next),
		});
	};
	const saveAliases = (next: AliasDraft[]) => {
		props.onChangeField("global", "models.aliases", {
			input: JSON.stringify(next),
		});
	};

	const savedProxyOptions = proxies
		.filter((proxy) => proxy.id.trim())
		.map((proxy) => ({
			value: proxy.id.trim(),
			label: formatProxyOptionLabel(proxy),
		}));

	const missingProxyOption = (selectedId: string) =>
		selectedId &&
		selectedId !== PROXY_DIRECT_VALUE &&
		!savedProxyOptions.some((opt) => opt.value === selectedId) ? (
			<option value={selectedId}>{selectedId} (unknown proxy)</option>
		) : null;

	const globalProxySummary = (() => {
		if (!defaultProxyId) return "System default";
		if (defaultProxyId === PROXY_DIRECT_VALUE) return "Direct";
		const match = proxies.find((proxy) => proxy.id.trim() === defaultProxyId);
		return match ? (match.label?.trim() || match.id.trim()) : defaultProxyId;
	})();

	const propagateProxyIdChange = (oldId: string, nextId: string | null) => {
		const prev = oldId.trim();
		if (!prev) return;
		if (defaultProxyId === prev) {
			setGlobalProxy(nextId ?? "");
		}
		for (const builtinId of ["openai", "anthropic", "gateway"] as const) {
			if (readVal(`models.providers.${builtinId}.proxy_id`, "global").trim() === prev) {
				setBuiltinProviderProxy(builtinId, nextId ?? "");
			}
		}
		if (customProviders.some((cp) => (cp.proxy_id ?? "").trim() === prev)) {
			saveCustomProviders(
				customProviders.map((cp) => {
					if ((cp.proxy_id ?? "").trim() !== prev) return cp;
					const { proxy_id: _removed, ...rest } = cp;
					return nextId ? { ...rest, proxy_id: nextId } : rest;
				}),
			);
		}
	};

	const allProviderOptions: { value: string; label: string }[] = [
		{ value: "openai", label: "OpenAI (Local OAuth - Codex)" },
		{ value: "anthropic", label: "Anthropic (Local OAuth - Claude)" },
		...customProviders
			.filter((cp) => cp.id.trim())
			.map((cp) => ({
				value: cp.id.trim(),
				label: cp.label?.trim() ? `${cp.label.trim()} (${cp.id.trim()})` : cp.id.trim(),
			})),
		...(catalog.gateway ? [{ value: "gateway", label: "Custom Gateway" }] : []),
	];

	const modelsForProvider = (providerId: string): { value: string; label: string }[] => {
		if (!providerId) return [];
		return catalog[providerId]?.models ?? [];
	};

	const scope: SettingsScope = props.tab === "project" ? "project" : "global";
	const isProject = scope === "project";
	const activeDrafts = isProject ? props.projectDrafts : props.globalDrafts;
	const isProxyOrProviderKey = (key: string) =>
		key === "models.proxies" ||
		key === "models.default_proxy_id" ||
		key === "models.custom_providers" ||
		key.startsWith("models.providers.");
	const hasUnsavedProxyOrProviderChanges =
		Object.keys(props.globalDrafts).some(isProxyOrProviderKey) ||
		Object.keys(props.projectDrafts).some(isProxyOrProviderKey);

	const isReset = (key: string) => {
		const draft = activeDrafts[key];
		return draft && "reset" in draft;
	};
	const gatewayFields = props.data.fields.filter((field) =>
		field.key.startsWith("models.providers.gateway.") &&
		(field.type === "secret"
			? (isProject ? field.project_secret_set : field.global_secret_set)
			: (isProject ? field.project_value : field.global_value) != null || !!activeDrafts[field.key]),
	);
	const keyStatus = (id: string) => {
		const key = `models.providers.${id}.api_key`;
		const field = fieldMap.get(key);
		if (!(isProject ? field?.project_secret_set : field?.global_secret_set)) {
			return isProject && field?.global_secret_set
				? <div className="mw-field-note">API key saved in Global</div> : null;
		}
		return (
			<div className="mw-row-head">
				<span className="mw-field-note">
					{isReset(key) ? (isProject ? "Will inherit on save" : "Key will be cleared on save") : "API key saved"}
				</span>
				<button type="button" className="mw-btn mw-btn-sm" disabled={props.busy || isReset(key)}
					onClick={() => props.onChangeField(scope, key, { reset: true })}>
					{isProject ? "Inherit" : "Clear API key"}
				</button>
			</div>
		);
	};
	const builtinProxy = (id: "openai" | "anthropic" | "gateway", label: string) => {
		if (isProject) return null;
		const proxyId = readVal(`models.providers.${id}.proxy_id`, "global").trim();
		return (
			<label className="mw-field mw-oauth-proxy">
				<span>Proxy</span>
				<select aria-label={`${label} proxy`} value={proxyId} disabled={props.busy}
					onChange={(e) => setBuiltinProviderProxy(id, e.target.value)}>
					<option value="">Inherit Global ({globalProxySummary})</option>
					<option value={PROXY_DIRECT_VALUE}>Direct (Bypass proxy)</option>
					{missingProxyOption(proxyId)}
					{savedProxyOptions.map((opt) => (
						<option key={opt.value} value={opt.value}>{opt.label}</option>
					))}
				</select>
			</label>
		);
	};
	const builtinProviders = (
		<section className="mw-group" aria-label="Local OAuth Modes">
			<header className="mw-group-header">
				<div className="mw-group-header-copy">
					<h3>Local OAuth Modes (Built-in)</h3>
					<span>Disabling a login stops Nimblings from using it. Files in <code>~/.codex</code> and <code>~/.claude</code> stay unchanged.</span>
				</div>
			</header>
			<div className="mw-oauth-grid">
				{([
					["openai", "OpenAI", "Codex", "codex_login"],
					["anthropic", "Anthropic", "Claude", "claude_oauth"],
				] as const).map(([id, label, login, status]) => {
					const key = `models.providers.${id}.local_oauth_enabled`;
					const enabled = readVal(key, scope) !== "false";
					const ready = enabled && catalog[id]?.auth_status === status;
					return (
						<div className="mw-oauth-cell" key={id}>
							<div className="mw-row-head">
								<span className="mw-row-title">{label} (Local OAuth - {login})</span>
								<label className={`mw-badge${ready ? " is-ok" : ""}`}>
									<input type="checkbox" aria-label={`${label} local OAuth`} checked={enabled}
										disabled={props.busy}
										onChange={(e) => props.onChangeField(scope, key, { input: e.target.checked })} />
									{enabled ? "Enabled" : "Disabled"}
								</label>
							</div>
							{ready && <div className="mw-field-note">Ready · {catalog[id]?.models.length ?? 0} models</div>}
							{isProject && fieldMap.get(key)?.project_value != null && (
								<button type="button" className="mw-btn mw-btn-sm" disabled={props.busy || isReset(key)}
									onClick={() => props.onChangeField(scope, key, { reset: true })}>Inherit Global OAuth setting</button>
							)}
							{!isProject ? (
								<ProviderCatalogStatusRow
									entry={catalog[id]}
									providerId={id}
									busy={props.busy}
									refreshingProviderId={props.refreshingProviderId}
									hasUnsavedProxyOrProviderChanges={hasUnsavedProxyOrProviderChanges}
									onRefreshProvider={(providerId) => props.onRefreshProviders(providerId)}
								/>
							) : null}
							{keyStatus(id)}
							{builtinProxy(id, label)}
						</div>
					);
				})}
			</div>
			{(catalog.gateway || gatewayFields.length > 0) && (
				<div className="mw-row mw-gateway-proxy-row">
					<div className="mw-row-head">
						<div>
							<span className="mw-row-title">Custom Gateway (Built-in)</span>
							{!isProject ? (
								<ProviderCatalogStatusRow
									entry={catalog.gateway}
									providerId="gateway"
									busy={props.busy}
									refreshingProviderId={props.refreshingProviderId}
									hasUnsavedProxyOrProviderChanges={hasUnsavedProxyOrProviderChanges}
									onRefreshProvider={(providerId) => props.onRefreshProviders(providerId)}
								/>
							) : (
								<div className="mw-row-sub">{catalog.gateway?.models.length ?? 0} models configured</div>
							)}
						</div>
						{gatewayFields.length > 0 && (
							<button type="button" className="mw-btn mw-btn-sm"
								disabled={props.busy || gatewayFields.every(f => isReset(f.key))}
								onClick={() => {
									for (const field of gatewayFields) props.onChangeField(scope, field.key, { reset: true });
								}}>
								{gatewayFields.every(f => isReset(f.key)) ? "Gateway will reset on save" : "Remove / Reset Gateway"}
							</button>
						)}
					</div>
					{keyStatus("gateway")}
					{builtinProxy("gateway", "Custom Gateway")}
				</div>
			)}
		</section>
	);

	if (props.tab === "providers") {
		return (
			<div className="mw-stack">
				<div className="mw-refresh-banner">
					<span>
						{hasUnsavedProxyOrProviderChanges
							? "You have unsaved proxy or provider changes. Save first to refresh models with your new settings."
							: "Model lists refresh automatically when you save proxy or provider changes, or you can refresh manually anytime."}
					</span>
					<button
						type="button"
						className="mw-btn"
						disabled={
							props.busy ||
							props.refreshingProviders ||
							hasUnsavedProxyOrProviderChanges
						}
						title={
							hasUnsavedProxyOrProviderChanges
								? "Save changes before refreshing all model lists"
								: "Refresh model catalogs for all added providers"
						}
						onClick={() => props.onRefreshProviders()}
					>
						<RefreshCw
							size={13}
							className={
								props.refreshingProviderId === "__all__"
									? "settings-spinner"
									: ""
							}
						/>
						{props.refreshingProviderId === "__all__"
							? "Refreshing all…"
							: "Refresh All Models"}
					</button>
				</div>

				<section className="mw-group" aria-label="Network Proxies">
					<header className="mw-group-header">
						<div className="mw-group-header-copy">
							<h3>Network Proxies</h3>
							<span>
								Save HTTPS / HTTP or SOCKS5 proxies. Mark one as Global to route all model providers through it by default, or select a proxy per provider below.
							</span>
						</div>
						<div className="mw-header-actions">
							<button
								type="button"
								className="mw-btn mw-btn-primary"
								disabled={props.busy}
								onClick={() => {
									const existingIds = new Set(proxies.map((p) => p.id.trim()));
									let idx = proxies.length + 1;
									while (existingIds.has(`proxy-${idx}`)) idx += 1;
									saveProxies([
										...proxies,
										{
											id: `proxy-${idx}`,
											label: `Proxy ${idx}`,
											url: "http://127.0.0.1:7890",
										},
									]);
								}}
							>
								<Plus size={13} /> Add Proxy
							</button>
						</div>
					</header>

					<div className="mw-proxy-global-bar">
						<div className="mw-proxy-global-copy">
							<span className="mw-row-title">Global Default Proxy</span>
							<span className="mw-row-sub">
								Applies to every provider set to Inherit Global (OAuth, API Key, LiteLLM, and model catalog fetches).
							</span>
						</div>
						<select
							className="mw-mode-select"
							aria-label="Global model proxy"
							value={defaultProxyId}
							disabled={props.busy}
							onChange={(e) => setGlobalProxy(e.target.value)}
						>
							<option value="">System default (No Nimblings proxy)</option>
							<option value={PROXY_DIRECT_VALUE}>Direct (Bypass system proxy)</option>
							{missingProxyOption(defaultProxyId)}
							{savedProxyOptions.map((opt) => (
								<option key={opt.value} value={opt.value}>
									{opt.label}
								</option>
							))}
						</select>
					</div>

					{proxies.length === 0 ? (
						<p className="mw-empty">
							No proxies saved yet. Click <strong>Add Proxy</strong> to configure an HTTP/HTTPS or SOCKS5 proxy.
						</p>
					) : null}

					{proxies.map((proxy, index) => {
						const trimmedId = proxy.id.trim();
						const rowKey = proxyRowKeysRef.current[index] ?? `proxy-row-fallback-${proxy.id}`;
						const committedId = committedProxyIdsRef.current.get(rowKey) ?? "";
						const originSavedId = proxy.previous_id?.trim() || committedId || trimmedId;
						const savedEndpoint = savedProxyEndpointById.get(originSavedId) ?? "";
						const currentEndpoint = normalizeUiProxyEndpoint(proxy.url);
						const savedPasswordInvalidated =
							Boolean(proxy.password_set) &&
							!proxy.clear_password &&
							Boolean(savedEndpoint) &&
							currentEndpoint !== savedEndpoint;
						const isGlobal = Boolean(committedId) && defaultProxyId === committedId;
						const { protocol, authority } = splitProxyUrl(proxy.url);
						const duplicateId =
							Boolean(trimmedId) &&
							proxies.some((other, otherIdx) => otherIdx !== index && other.id.trim() === trimmedId);
						const idValidationError = !trimmedId
							? "Proxy ID is required."
							: !isValidUiProxyId(trimmedId)
								? `Invalid or reserved proxy ID '${trimmedId}'.`
								: duplicateId
									? `Duplicate proxy ID '${trimmedId}'.`
									: undefined;
						const rowError = proxyRowErrors[rowKey] ?? proxy.malformed_reason ?? idValidationError;
						const setRowError = (message: string | undefined) => {
							setProxyRowErrors((prev) => {
								if (!message) {
									if (!(rowKey in prev)) return prev;
									const { [rowKey]: _drop, ...rest } = prev;
									return rest;
								}
								return { ...prev, [rowKey]: message };
							});
						};
						const updateProxy = (patch: Partial<ModelProxyDraft>) => {
							const copy = [...proxies];
							copy[index] = { ...proxy, ...patch };
							saveProxies(copy);
						};
						const applyEndpointChange = (
							nextUrl: string,
							extraPatch?: Partial<ModelProxyDraft>,
						) => {
							const nextEndpoint = normalizeUiProxyEndpoint(nextUrl);
							const hasNewPastedPassword =
								extraPatch?.password !== undefined && extraPatch.password.length > 0;
							if (hasNewPastedPassword) {
								if (!nextEndpoint) {
									passwordBoundEndpointRef.current.delete(rowKey);
									const { password: _dropPw, ...safeExtra } = extraPatch ?? {};
									updateProxy({ url: nextUrl, ...safeExtra, password: undefined });
									return;
								}
								passwordBoundEndpointRef.current.set(rowKey, nextEndpoint);
								updateProxy({ url: nextUrl, ...extraPatch });
								return;
							}
							const boundEndpoint =
								passwordBoundEndpointRef.current.get(rowKey) ?? savedEndpoint;
							// Never carry an unbound draft password or a password bound to a different endpoint.
							const shouldDropPassword =
								!boundEndpoint || nextEndpoint !== boundEndpoint;
							if (shouldDropPassword) {
								passwordBoundEndpointRef.current.delete(rowKey);
							}
							updateProxy({
								url: nextUrl,
								...extraPatch,
								...(shouldDropPassword && proxy.password ? { password: undefined } : {}),
							});
						};
						return (
							<div className="mw-row" key={rowKey} data-testid={`model-proxy-${index}`}>
								<div className="mw-row-head">
									<div className="mw-row-head-left">
										<span className="mw-row-title">{proxy.label?.trim() || trimmedId || "New Proxy"}</span>
										<span className="mw-badge">{proxyProtocolLabel(protocol)}</span>
									</div>
									<div className="mw-row-head-right">
										<button
											type="button"
											className={`mw-scope-btn${isGlobal ? " is-global" : ""}`}
											aria-pressed={isGlobal}
											disabled={props.busy || !trimmedId || Boolean(idValidationError)}
											onClick={() => {
												if (committedId && committedId !== trimmedId) {
													propagateProxyIdChange(committedId, trimmedId);
												}
												committedProxyIdsRef.current.set(rowKey, trimmedId);
												setGlobalProxy(isGlobal ? "" : trimmedId);
											}}
										>
											<Globe2 size={12} />
											{isGlobal ? "Global (All providers)" : "Set as Global"}
										</button>
										<button
											type="button"
											className="mw-icon-btn"
											title="Remove proxy"
											aria-label={`Remove proxy ${index + 1}`}
											disabled={props.busy}
											onClick={() => {
												proxyRowKeysRef.current.splice(index, 1);
												committedProxyIdsRef.current.delete(rowKey);
												passwordBoundEndpointRef.current.delete(rowKey);
												setRowError(undefined);
												saveProxies(proxies.filter((_, i) => i !== index));
												// Only remove references owned by this row's last validated committed ID;
												// never clear another proxy's references if the user typed a duplicate/invalid draft ID.
												if (committedId && isValidUiProxyId(committedId)) {
													propagateProxyIdChange(committedId, null);
												}
											}}
										>
											<Trash2 size={14} />
										</button>
									</div>
								</div>
								{rowError ? (
									<p className="mw-inline-error" role="alert">
										{rowError}
									</p>
								) : null}
								<div className="mw-grid-3">
									<label className="mw-field">
										<span>Proxy ID</span>
										<input
											type="text"
											aria-label={`Proxy ${index + 1} ID`}
											value={proxy.id}
											placeholder="local-socks5"
											disabled={props.busy}
											onChange={(e) => {
												const nextId = e.target.value;
												const stablePreviousId =
													proxy.previous_id?.trim() ||
													(savedProxyEndpointById.has(committedId) ? committedId : undefined);
												updateProxy({
													id: nextId,
													previous_id:
														stablePreviousId && nextId.trim() !== stablePreviousId
															? stablePreviousId
															: undefined,
												});
											}}
											onBlur={() => {
												if (!trimmedId || idValidationError) return;
												if (committedId && committedId !== trimmedId) {
													propagateProxyIdChange(committedId, trimmedId);
												}
												committedProxyIdsRef.current.set(rowKey, trimmedId);
											}}
										/>
									</label>
									<label className="mw-field">
										<span>Display Name</span>
										<input
											type="text"
											aria-label={`Proxy ${index + 1} name`}
											value={proxy.label ?? ""}
											placeholder="Local SOCKS5 / Example HTTPS"
											disabled={props.busy}
											onChange={(e) => updateProxy({ label: e.target.value })}
										/>
									</label>
									<label className="mw-field">
										<span>Protocol</span>
										<select
											aria-label={`Proxy ${index + 1} protocol`}
											value={protocol}
											disabled={props.busy}
											onChange={(e) => {
												const nextProtocol = e.target.value as ProxyProtocol;
												setRowError(undefined);
												applyEndpointChange(
													composeProxyUrl(nextProtocol, authority || "127.0.0.1:7890"),
												);
											}}
										>
											<option value="http">HTTP / HTTPS Proxy (http://)</option>
											<option value="https">HTTPS TLS Proxy (https://)</option>
											<option value="socks5h">SOCKS5 Proxy — Remote DNS (socks5h://)</option>
											<option value="socks5">SOCKS5 Proxy — Local DNS (socks5://)</option>
										</select>
									</label>
									<label className="mw-field">
										<span>Proxy Address</span>
										<input
											type="text"
											aria-label={`Proxy ${index + 1} address`}
											value={authority}
											placeholder={protocol.startsWith("socks5") ? "127.0.0.1:1080" : "127.0.0.1:7890"}
											disabled={props.busy}
											onChange={(e) => {
												const parsed = parsePastedProxyInput(protocol, e.target.value);
												if (parsed.error || !parsed.url) {
													setRowError(
														parsed.error ??
															"Invalid proxy address.",
													);
													return;
												}
												setRowError(undefined);
												applyEndpointChange(parsed.url, {
													...(parsed.username !== undefined ? { username: parsed.username } : {}),
													...(parsed.password !== undefined
														? { password: parsed.password, clear_password: false }
														: {}),
												});
											}}
										/>
									</label>
									<label className="mw-field">
										<span>Username (Optional)</span>
										<input
											type="text"
											aria-label={`Proxy ${index + 1} username`}
											value={proxy.username ?? ""}
											placeholder="Optional"
											disabled={props.busy}
											onChange={(e) => updateProxy({ username: e.target.value })}
										/>
									</label>
									<label className="mw-field">
										<span>Password (Optional)</span>
										<div className="mw-proxy-password-row">
											<input
												type="password"
												aria-label={`Proxy ${index + 1} password`}
												value={proxy.password ?? ""}
												placeholder={
													!currentEndpoint
														? "Enter a valid proxy address first"
														: savedPasswordInvalidated
															? "Endpoint changed · re-enter password"
															: proxy.password_set && !proxy.clear_password
																? "Password saved · enter to replace"
																: "Optional"
												}
												disabled={props.busy || !currentEndpoint}
												onChange={(e) => {
													if (!currentEndpoint) return;
													const nextPw = e.target.value;
													if (nextPw) {
														passwordBoundEndpointRef.current.set(rowKey, currentEndpoint);
													} else {
														passwordBoundEndpointRef.current.delete(rowKey);
													}
													updateProxy({
														password: nextPw,
														clear_password: false,
													});
												}}
											/>
											{proxy.password_set &&
											!savedPasswordInvalidated &&
											!proxy.clear_password &&
											!proxy.password ? (
												<button
													type="button"
													className="mw-btn mw-btn-sm"
													disabled={props.busy}
													onClick={() => updateProxy({ password: "", clear_password: true })}
												>
													Clear
												</button>
											) : null}
										</div>
									</label>
								</div>
							</div>
						);
					})}
				</section>

				{builtinProviders}

				<section className="mw-group" aria-label="API Key and Gateway Providers">
					<header className="mw-group-header">
						<div className="mw-group-header-copy">
							<h3>API Key & Gateway Providers</h3>
							<span>OpenAI-compatible or Anthropic-compatible endpoints (Inference Hub, OpenRouter, vLLM…)</span>
						</div>
						<div className="mw-header-actions">
							<button
								type="button"
								className="mw-btn"
								disabled={
									props.busy ||
									props.refreshingProviders ||
									hasUnsavedProxyOrProviderChanges
								}
								onClick={() => props.onRefreshProviders()}
							>
								<RefreshCw size={13} className={props.refreshingProviders ? "settings-spinner" : ""} />
								{props.refreshingProviders ? "Refreshing…" : "Refresh Models"}
							</button>
							<button
								type="button"
								className="mw-btn mw-btn-primary"
								disabled={props.busy}
								onClick={() => {
									const existingIds = new Set(customProviders.map((p) => p.id));
									let idx = customProviders.length + 1;
									while (existingIds.has(`api-${idx}`)) idx += 1;
									saveCustomProviders([
										...customProviders,
										{
											id: `api-${idx}`,
											label: `API Gateway ${idx}`,
											protocol: "openai_responses",
											base_url: "https://api.openai.com/v1",
											auth_source: "api_key_env",
											api_key_env: "OPENAI_API_KEY",
										},
									]);
								}}
							>
								<Plus size={13} /> Add API / Gateway
							</button>
						</div>
					</header>

					{customProviders.length === 0 ? (
						<p className="mw-empty">
							No API Key / Gateway providers configured. Click <strong>Add API / Gateway</strong> to add one.
						</p>
					) : null}

					{customProviders.map((cp, index) => {
						const info = catalog[cp.id];
						const update = (patch: Partial<CustomProviderDraft>) => {
							const copy = [...customProviders];
							copy[index] = { ...cp, ...patch };
							saveCustomProviders(copy);
						};
						return (
							<div className="mw-row" key={`cp-${index}`} data-testid={`custom-provider-${index}`}>
								<div className="mw-row-head">
									<span className="mw-row-title">{cp.label?.trim() || cp.id || "New Provider"}</span>
									<div className="mw-row-head-right">
										{info ? (
											<span className={`mw-badge${info.models.length > 0 ? " is-ok" : info.error ? " is-err" : ""}`}>
												{info.models.length > 0
													? `${info.models.length} models`
													: info.error
														? info.error
														: "No models yet"}
											</span>
										) : (
											<span className="mw-badge">Unsaved · Save to fetch models</span>
										)}
										<button
											type="button"
											className="mw-icon-btn"
											title="Remove provider"
											aria-label={`Remove provider ${index + 1}`}
											disabled={props.busy}
											onClick={() => {
												saveCustomProviders(customProviders.filter((_, i) => i !== index));
											}}
										>
											<Trash2 size={14} />
										</button>
									</div>
								</div>
								{info ? (
									<ProviderCatalogStatusRow
										entry={info}
										providerId={cp.id}
										busy={props.busy}
										refreshingProviderId={props.refreshingProviderId}
										hasUnsavedProxyOrProviderChanges={hasUnsavedProxyOrProviderChanges}
										onRefreshProvider={(id) => props.onRefreshProviders(id)}
									/>
								) : null}
								<div className="mw-grid-3">
									<label className="mw-field">
										<span>Provider ID</span>
										<input
											type="text"
											aria-label={`Provider ${index + 1} ID`}
											value={cp.id}
											placeholder="sample-gateway"
											disabled={props.busy}
											onChange={(e) => update({ id: e.target.value })}
										/>
									</label>
									<label className="mw-field">
										<span>Display Name</span>
										<input
											type="text"
											aria-label={`Provider ${index + 1} name`}
											value={cp.label ?? ""}
											placeholder="Sample Gateway"
											disabled={props.busy}
											onChange={(e) => update({ label: e.target.value })}
										/>
									</label>
									<label className="mw-field">
										<span>API Protocol</span>
										<select
											aria-label={`Provider ${index + 1} protocol`}
											value={cp.protocol}
											disabled={props.busy}
											onChange={(e) =>
												update({
													protocol: e.target.value as "openai_responses" | "anthropic_messages",
												})
											}
										>
											<option value="openai_responses">OpenAI Responses (/v1/responses)</option>
											<option value="anthropic_messages">Anthropic Messages (/v1/messages)</option>
										</select>
									</label>
									<label className="mw-field">
										<span>Base URL</span>
										<input
											type="text"
											aria-label={`Provider ${index + 1} base URL`}
											value={cp.base_url}
											placeholder="https://gateway.example.com/v1"
											disabled={props.busy}
											onChange={(e) => update({ base_url: e.target.value })}
										/>
									</label>
									<label className="mw-field">
										<span>Key Source</span>
										<select
											aria-label={`Provider ${index + 1} key source`}
											value={cp.auth_source}
											disabled={props.busy}
											onChange={(e) =>
												update(e.target.value === "api_key_env"
													? { auth_source: "api_key_env", api_key: "", clear_api_key: !!cp.api_key_set }
													: { auth_source: "api_key" })
											}
										>
											<option value="api_key_env">Environment Variable</option>
											<option value="api_key">Direct API Key</option>
										</select>
									</label>
									{cp.auth_source === "api_key" ? (
										<label className="mw-field">
											<span>API Key</span>
											<div className="mw-proxy-password-row">
												<input
													type="password"
													aria-label={`Provider ${index + 1} API key`}
													value={cp.api_key ?? ""}
													placeholder={cp.clear_api_key ? "Key will be cleared on save" : cp.api_key_set ? "Key saved · enter to replace" : "sk-..."}
													disabled={props.busy}
													onChange={(e) => update({ api_key: e.target.value, clear_api_key: false })}
												/>
												{cp.api_key_set && (
													<button type="button" className="mw-btn mw-btn-sm" disabled={props.busy}
														onClick={() => update({ api_key: "", clear_api_key: !cp.clear_api_key })}>
														{cp.clear_api_key ? "Restore" : "Clear"}
													</button>
												)}
											</div>
										</label>
									) : (
										<label className="mw-field">
											<span>Environment Variable</span>
											<input
												type="text"
												aria-label={`Provider ${index + 1} env var`}
												value={cp.api_key_env ?? ""}
												placeholder="GATEWAY_API_KEY"
												disabled={props.busy}
												onChange={(e) => update({ api_key_env: e.target.value })}
											/>
											{cp.clear_api_key && <span className="mw-field-note">Key will be cleared on save</span>}
										</label>
									)}
									<label className="mw-field">
										<span>Proxy</span>
										<select
											aria-label={`Provider ${index + 1} proxy`}
											value={cp.proxy_id ?? ""}
											disabled={props.busy}
											onChange={(e) => {
												const nextProxy = e.target.value.trim();
												update({ proxy_id: nextProxy || undefined });
											}}
										>
											<option value="">Inherit Global ({globalProxySummary})</option>
											<option value={PROXY_DIRECT_VALUE}>Direct (Bypass proxy)</option>
											{missingProxyOption(cp.proxy_id ?? "")}
											{savedProxyOptions.map((opt) => (
												<option key={opt.value} value={opt.value}>
													{opt.label}
												</option>
											))}
										</select>
									</label>
								</div>
							</div>
						);
					})}
				</section>

				<section className="mw-group" aria-label="Model Aliases">
					<header className="mw-group-header">
						<div className="mw-group-header-copy">
							<h3>Model Aliases</h3>
							<span>Bind a short name to a Provider + Model. Effort is always chosen independently per role.</span>
						</div>
						<div className="mw-header-actions">
							<button
								type="button"
								className="mw-btn mw-btn-primary"
								disabled={props.busy}
								onClick={() => {
									const firstProvider = customProviders[0]?.id || "openai";
									const firstModel = modelsForProvider(firstProvider)[0]?.value ?? "gpt-6.2-sol";
									const existingNames = new Set(aliases.map((a) => a.name));
									let idx = aliases.length + 1;
									while (existingNames.has(`alias-${idx}`)) idx += 1;
									saveAliases([
										...aliases,
										{
											name: `alias-${idx}`,
											provider_id: firstProvider,
											model_id: firstModel,
										},
									]);
								}}
							>
								<Plus size={13} /> Add Alias
							</button>
						</div>
					</header>

					{aliases.length === 0 ? (
						<p className="mw-empty">
							No aliases yet. Click <strong>Add Alias</strong> to bind a short name to a provider and model.
						</p>
					) : (
						<div className="mw-alias-list">
							<div className="mw-alias-header">
								<span>Alias</span>
								<span>Provider</span>
								<span>Model (click & type to search)</span>
								<span />
							</div>
							{aliases.map((alias, index) => {
								const updateAlias = (patch: Partial<AliasDraft>) => {
									const copy = [...aliases];
									copy[index] = { ...alias, ...patch };
									saveAliases(copy);
								};
								return (
									<div className="mw-alias-row" key={`alias-${index}`} data-testid={`alias-row-${index}`}>
										<input
											type="text"
											className="mw-alias-name"
											aria-label={`Alias ${index + 1} name`}
											placeholder="demoAlias"
											value={alias.name}
											disabled={props.busy}
											onChange={(e) => updateAlias({ name: e.target.value })}
										/>
										<select
											aria-label={`Alias ${index + 1} provider`}
											value={alias.provider_id}
											disabled={props.busy}
											onChange={(e) => {
												const nextProv = e.target.value;
												const nextModels = modelsForProvider(nextProv);
												updateAlias({
													provider_id: nextProv,
													model_id: nextModels[0]?.value ?? "",
												});
											}}
										>
											{allProviderOptions.map((opt) => (
												<option key={opt.value} value={opt.value}>
													{opt.label}
												</option>
											))}
										</select>
										<ModelSelector
											id={`alias-model-${index}`}
											label={`Alias ${index + 1} model`}
											value={alias.model_id}
											options={modelsForProvider(alias.provider_id)}
											disabled={props.busy}
											placeholder="Click & type keywords (e.g. gem pro)…"
											onChange={(val) => updateAlias({ model_id: val })}
										/>
										<button
											type="button"
											className="mw-icon-btn"
											title="Delete alias"
											aria-label={`Delete alias ${index + 1}`}
											disabled={props.busy}
											onClick={() => saveAliases(aliases.filter((_, i) => i !== index))}
										>
											<Trash2 size={14} />
										</button>
									</div>
								);
							})}
						</div>
					)}
				</section>
			</div>
		);
	}

	const roleEntries = [
		...(isProject
			? []
			: [
					{
						id: "default",
						title: "Global Default",
						note: "Primary fallback used when a role does not set its own model",
						providerKey: "models.default_provider_id",
						modelKey: "models.default_model_id",
						effortKey: undefined as string | undefined,
					},
				]),
		{
			id: "captain",
			title: "Captain",
			note: "Coordinating agent that plans Graphs and delegates work",
			providerKey: "models.captain_graph_generator.provider_id",
			modelKey: "models.captain_graph_generator.model_id",
			effortKey: "models.captain_graph_generator.reasoning_effort",
		},
		{
			id: "teammate_default",
			title: "Teammate default",
			note: "Default model for Teammates unless an individual Teammate sets its own model",
			providerKey: "models.teammate_default.provider_id",
			modelKey: "models.teammate_default.model_id",
			effortKey: "models.teammate_default.reasoning_effort",
		},
		{
			id: "ainode",
			title: "Default AINode",
			note: "Used by Graph AINodes without an assigned Teammate",
			providerKey: "models.flow_runtime.provider_id",
			modelKey: "models.flow_runtime.model_id",
			effortKey: "models.flow_runtime.reasoning_effort",
		},
		{
			id: "nimbling",
			title: "Nimbling Sub-agent",
			note: "Used by temporary sub-agents spawned during execution",
			providerKey: "models.nimbling_agent.provider_id",
			modelKey: "models.nimbling_agent.model_id",
			effortKey: "models.nimbling_agent.reasoning_effort",
		},
	];

	const applyAliasToRole = (
		role: (typeof roleEntries)[number],
		alias: ModelAliasOption,
	) => {
		props.onChangeField(scope, role.providerKey, { input: alias.provider_id });
		props.onChangeField(scope, role.modelKey, { input: alias.model_id });
	};

	const isRoleOverriddenInScope = (role: (typeof roleEntries)[number]): boolean => {
		const keys = [role.providerKey, role.modelKey, ...(role.effortKey ? [role.effortKey] : [])];
		return keys.some((k) => {
			const d = activeDrafts[k];
			if (d) return "input" in d;
			const f = fieldMap.get(k);
			if (!f) return false;
			return isProject ? f.project_value !== undefined : f.global_value !== undefined;
		});
	};

	return (
		<div className="mw-stack">
			{isProject && builtinProviders}
			<section className="mw-group" aria-label="Model Assignments">
				<header className="mw-group-header">
					<div className="mw-group-header-copy">
						<h3>{isProject ? "Project Role Overrides" : "Global Default Model Assignments"}</h3>
						<span>
							{isProject
								? "All 4 roles inherit Global by default. Switch any role to override in this project."
								: "Configure Global defaults separately for Captain, Teammates, AINodes, and Nimblings. Effort is chosen independently."}
						</span>
					</div>
				</header>

				{roleEntries.map((role) => {
					const overridden = isRoleOverriddenInScope(role);
					const showInheritToggle = isProject || role.id !== "default";
					const usingFallback = showInheritToggle && !overridden;

					const selectedProvider = readVal(role.providerKey, scope);
					const selectedModel = readVal(role.modelKey, scope);
					const selectedEffort = role.effortKey ? readVal(role.effortKey, scope) : "";

					const globalProvider = readVal(role.providerKey, "global");
					const globalModel = readVal(role.modelKey, "global");
					const globalDefaultProvider = readVal("models.default_provider_id", "global");
					const globalDefaultModel = readVal("models.default_model_id", "global");

					const rawSummaryModel = isProject
						? globalModel || globalDefaultModel
						: globalDefaultModel;
					const shortModel = rawSummaryModel.includes("/")
						? rawSummaryModel.slice(rawSummaryModel.lastIndexOf("/") + 1)
						: rawSummaryModel;
					const fallbackSummary = isProject
						? `${globalProvider || globalDefaultProvider} / ${shortModel}`
						: `${globalDefaultProvider} / ${shortModel}`;

					const explicitProviderDraft = activeDrafts[role.providerKey];
					const providerPicked =
						explicitProviderDraft && "input" in explicitProviderDraft
							? String(explicitProviderDraft.input ?? "")
							: selectedProvider;

					const visibleAliases: ModelAliasOption[] = providerPicked
						? aliases.filter((a) => a.provider_id === providerPicked)
						: aliases;
					const visibleModels = providerPicked ? modelsForProvider(providerPicked) : [];

					return (
						<div className="mw-row" key={`${scope}:${role.id}`}>
							<div className="mw-row-head">
								<div>
									<div className="mw-row-title">{role.title}</div>
									<div className="mw-row-sub">{role.note}</div>
								</div>
								{showInheritToggle ? (
									<select
										className="mw-mode-select"
										aria-label={`${role.title} mode`}
										value={usingFallback ? "fallback" : "custom"}
										disabled={props.busy}
										onChange={(e) => {
											if (e.target.value === "fallback") {
												props.onChangeField(scope, role.providerKey, { reset: true });
												props.onChangeField(scope, role.modelKey, { reset: true });
												if (role.effortKey) {
													props.onChangeField(scope, role.effortKey, { reset: true });
												}
											} else {
												const initProv = selectedProvider || globalDefaultProvider || "openai";
												const initModel = selectedModel || globalDefaultModel || "";
												props.onChangeField(scope, role.providerKey, { input: initProv });
												if (initModel) {
													props.onChangeField(scope, role.modelKey, { input: initModel });
												}
											}
										}}
									>
										<option value="fallback">
											{isProject ? `Inherit Global (${fallbackSummary})` : `Use Global Default (${fallbackSummary})`}
										</option>
										<option value="custom">
											{isProject ? "Override in Project" : "Set specifically"}
										</option>
									</select>
								) : null}
							</div>

							{usingFallback ? null : (
								<div className={`mw-assign-grid${role.effortKey ? "" : " no-effort"}`}>
									<label className="mw-field">
										<span>Provider</span>
										<select
											aria-label={`${role.title} provider`}
											value={providerPicked}
											disabled={props.busy}
											onChange={(e) => {
												const nextProv = e.target.value;
												props.onChangeField(scope, role.providerKey, { input: nextProv });
												if (nextProv && catalog[nextProv]?.models.length) {
													const currentStillValid = catalog[nextProv]!.models.some(
														(m) => m.value === selectedModel,
													);
													if (!currentStillValid) {
														props.onChangeField(scope, role.modelKey, {
															input: catalog[nextProv]!.models[0]!.value,
														});
													}
												}
											}}
										>
											<option value="">Any (pick by Alias)</option>
											{allProviderOptions.map((opt) => (
												<option key={opt.value} value={opt.value}>
													{opt.label}
												</option>
											))}
										</select>
									</label>

									<label className="mw-field">
										<span>{providerPicked ? "Model / Alias (click & type to filter)" : "Alias (auto-fills Provider)"}</span>
										<ModelSelector
											id={`mw-${scope}-${role.id}-model`}
											label={`${role.title} model`}
											value={selectedModel}
											options={visibleModels}
											aliases={visibleAliases}
											disabled={props.busy}
											placeholder={
												providerPicked
													? `Click & type keywords (e.g. gem pro, gpt 6.2)…`
													: "Click & type alias name (e.g. demoAlias)…"
											}
											onSelectAlias={(alias) => applyAliasToRole(role, alias)}
											onChange={(val) => {
												props.onChangeField(scope, role.modelKey, { input: val });
											}}
										/>
									</label>

									{role.effortKey ? (() => {
										const modelMeta = providerPicked
											? catalog[providerPicked]?.models.find((m) => m.value === selectedModel)
											: undefined;
										const advertisedEfforts = modelMeta?.supported_reasoning_efforts;
										const effortChoices: readonly string[] =
											advertisedEfforts ?? MODEL_REASONING_EFFORTS;
										const effortDisabled =
											props.busy ||
											(advertisedEfforts !== undefined && advertisedEfforts.length === 0);
										const defaultLabel =
											advertisedEfforts !== undefined && advertisedEfforts.length === 0
												? "Unsupported"
												: modelMeta?.default_reasoning_effort
													? `Default (${effortDisplayName(modelMeta.default_reasoning_effort)})`
													: "Default";
										const hasUnlistedSelection = Boolean(
											selectedEffort && !effortChoices.includes(selectedEffort),
										);
										return (
											<label className="mw-field">
												<span>Effort</span>
												<select
													aria-label={`${role.title} effort`}
													value={selectedEffort}
													disabled={effortDisabled && !hasUnlistedSelection}
													onChange={(e) => {
														const v = e.target.value;
														props.onChangeField(
															scope,
															role.effortKey!,
															v ? { input: v } : { reset: true },
														);
													}}
												>
													<option value="">{defaultLabel}</option>
													{hasUnlistedSelection ? (
														<option value={selectedEffort} disabled>
															{effortDisplayName(selectedEffort)} (unsupported)
														</option>
													) : null}
													{effortChoices.map((eff) => (
														<option key={eff} value={eff}>
															{effortDisplayName(eff)}
														</option>
													))}
												</select>
											</label>
										);
									})() : null}
								</div>
							)}
						</div>
					);
				})}
			</section>
		</div>
	);
}
