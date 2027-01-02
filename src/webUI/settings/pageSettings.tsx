import { WorkspaceStorageModal } from "../sessions/workspaceStorageModal";
import { workspaceClient } from "../navigation/workspaceClient";
import { qk } from "../data/queryKeys";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	FolderOpen,
	Globe2,
	LoaderCircle,
	Search,
	Settings2,
	Save,
	Server,
	Play,
	Image,
} from "lucide-react";
import {
	useEffect,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { type SettingsFieldDTO, type SettingsReadDTO } from "../../server";
import {
	readSettings,
	applySettings,
	reconnectMcpServer,
	stopSessionMcpRuntime,
	refreshSessionSkillCatalog,
	refreshProviders,
	type SettingsScope,
	saveSettings,
	settingsQueryKey,
} from "./settingsClient";
import { ModelsWorkbench, type ModelsTab } from "./modelsWorkbench";
import { SetupGuide } from "../setup/setupGuide";
import { SettingsField } from "./settingsFields";
import { prepareSettingsChanges, type SettingDraft, type SettingsDraft } from "./settingsDraft";
import "./settings.css";
import { SettingsRuntimeStatus } from "./settingsStatus";
import { setTheme, THEMES, useTheme } from "../components/theme";
import {
	appearanceSearchText,
	groupFields,
	type Section,
	sections,
} from "./settingsSections";


function mcpErrorDescription(code: string): string {
	switch (code) {
		case "timeout":
			return "Connection timed out. Check network connectivity or increase the timeout, then reconnect.";
		case "auth_failed":
			return "Authentication failed (HTTP 401/403). Check the configured credentials or headers, then reconnect.";
		case "http_error":
			return "Remote MCP server returned an HTTP error. Check the server URL and status, then reconnect.";
		case "unreachable":
			return "Server could not be reached. Check the command, URL, or network/proxy settings, then reconnect.";
		default:
			return "Connection failed. Check the command or URL and credentials, then reconnect.";
	}
}

export function McpRuntimeStatus(props: {
	runtime: SettingsReadDTO["mcp_runtime"];
	disabled?: boolean;
	pendingServerId?: string;
	onStop?: () => void;
	stopBusy?: boolean;
	onReconnect?: (serverId: string) => void;
}) {
	const servers = props.runtime?.servers;
	return (
		<section className="mcp-runtime" aria-label="MCP connection status">
			<h3>Connections in this project</h3>
			{props.onStop && (
				<button type="button" className="text-button" onClick={props.onStop}
					title="Stop MCP servers shared by sessions in this project"
					disabled={props.stopBusy || !servers?.some(server =>
						["ready", "connected", "connecting", "discovering", "starting", "running"].includes(server.state))}>
					Stop MCP
				</button>
			)}
			{!servers ? (
				<p className="muted">Connection status is not available yet.</p>
			) : !servers.length ? (
				<p className="muted">
					No active MCP configuration. Save and Apply your servers to connect.
				</p>
			) : (
				<ul>
					{servers.map((server) => (
						<li key={server.server_id}>
							<strong>{server.server_id}</strong>
							<span className="state-chip">
								{server.state.replaceAll("_", " ")}
							</span>
							<span>{server.tool_count} tools</span>
							{server.state !== "disabled" && props.onReconnect ? (
								<button
									type="button"
									className="text-button"
									disabled={props.disabled}
									onClick={() => props.onReconnect?.(server.server_id)}
								>
									{props.pendingServerId === server.server_id
										? "Reconnecting…"
										: "Reconnect"}
								</button>
							) : null}
							{server.error_code ? (
								<span className="mcp-connection-error">
									{mcpErrorDescription(server.error_code)}
								</span>
							) : null}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}


export function AppearanceSettings() {
	const { theme, persisted } = useTheme();
	return (
		<section className="settings-group settings-appearance" aria-label="Theme">
			<header className="settings-group-header">
				<h3>Theme</h3>
				<span>{persisted ? "Saved in this browser" : "This browser did not keep the choice; it lasts until the page reloads"}</span>
			</header>
			<div className="settings-theme-options" role="radiogroup" aria-label="Theme">
				{THEMES.map((item) => (
					<label key={item.id} className={`settings-theme-option${theme === item.id ? " selected" : ""}`}>
						<input
							type="radio"
							name="nimblings-theme"
							value={item.id}
							checked={theme === item.id}
							onChange={() => setTheme(item.id)}
						/>
						<span className={`settings-theme-swatch settings-theme-swatch-${item.id}`} aria-hidden="true">
							<span />
							<span />
							<span />
						</span>
						<span className="settings-theme-text">
							<strong>{item.label}</strong>
							<small>{item.description}</small>
						</span>
					</label>
				))}
			</div>
			<p className="settings-theme-note">
				Applies right away to conversations in every tab of this browser. It is not part of Save or Apply.
			</p>
		</section>
	);
}


export function ImageProtocolNote() {
	return (
		<div className="settings-image-note">
			<span className="settings-image-icon">
				<Image size={21} />
			</span>
			<div>
				<strong>OpenAI Images</strong>
				<p>
					Generate and edit images using the OpenAI Images API. Compatible
					endpoints must support the same request format and return PNG image
					data.
				</p>
				<details>
					<summary>Can I use another image provider?</summary>
					<p>
						A compatible chat API does not guarantee compatible image
						generation. Gemini, FLUX and other native APIs need their own
						adapters. Codex login uses its own endpoint; a custom Images URL
						requires API-key authentication.
					</p>
				</details>
			</div>
		</div>
	);
}

export function SettingsGroup(props: {
	name: string;
	note?: string;
	expanded: boolean;
	children: ReactNode;
}) {
	if (props.name === "Provider defaults")
		return (
			<details
				className="settings-group settings-advanced"
				open={props.expanded || undefined}
			>
				<summary className="settings-group-header">
					<h3>{props.name}</h3>
					<span>{props.note}</span>
				</summary>
				{props.children}
			</details>
		);
	return (
		<section className="settings-group" aria-label={props.name}>
			<header className="settings-group-header">
				<h3>{props.name}</h3>
				{props.note ? <span>{props.note}</span> : null}
			</header>
			{props.children}
		</section>
	);
}

 // keeps module and stylesheet load order (file split)

const emptyDraft = (): SettingsDraft => ({ fields: {} });

export function SettingsPage(props: {
	sessionId?: string;
	onClose: () => void;
	initialSection?: Section;
}) {
	const client = useQueryClient();
	const query = useQuery({
		queryKey: settingsQueryKey,
		queryFn: ({ signal }) => readSettings(signal),
		retry: false,
		refetchOnWindowFocus: true,
		refetchInterval: 5_000,
	});
	const [scope, setScope] = useState<SettingsScope>(() => {
		try {
			return sessionStorage.getItem("nimblings.settings.scope") === "project"
				? "project"
				: "global";
		} catch {
			return "global";
		}
	});
	const [section, setSection] = useState<Section>(
		props.initialSection ?? "models",
	);
	const [modelsTab, setModelsTab] = useState<ModelsTab>(() =>
		scope === "project" ? "project" : "global",
	);
	const [search, setSearch] = useState("");
	const [drafts, setDrafts] = useState<Record<SettingsScope, SettingsDraft>>({
		global: emptyDraft(),
		project: emptyDraft(),
	});
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [confirmClose, setConfirmClose] = useState(false);
	const closeRef = useRef<HTMLButtonElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const data = query.data;
	const current = drafts[scope];
	const count = Object.keys(current.fields).length;
	const dirty =
		Object.keys(drafts.global.fields).length +
		Object.keys(drafts.project.fields).length;
	const mutation = useMutation({
		mutationFn: (input: {
			scope: SettingsScope;
			draft: SettingsDraft;
			data: SettingsReadDTO;
		}) =>
			saveSettings(
				input.scope,
				input.draft.revision ?? input.data.scopes[input.scope].revision,
				prepareSettingsChanges(input.data.fields, input.draft.fields),
			),
		onMutate: () => client.cancelQueries({ queryKey: settingsQueryKey }),
		onSuccess: async (next, input) => {
			await client.cancelQueries({ queryKey: settingsQueryKey });
			client.setQueryData(settingsQueryKey, next);
			setDrafts((previous) => ({ ...previous, [input.scope]: emptyDraft() }));
			setError("");
			setNotice("");
		},
		onError: (reason) => {
			setError(
				reason instanceof Error ? reason.message : "Unable to save settings.",
			);
			setNotice("");
		},
	});

	const applyMutation = useMutation({
		mutationFn: (data: SettingsReadDTO) =>
			applySettings({
				global: data.scopes.global.revision,
				project: data.scopes.project.revision,
			}),
		onMutate: () => client.cancelQueries({ queryKey: settingsQueryKey }),
		onSuccess: async (next) => {
			await client.cancelQueries({ queryKey: settingsQueryKey });
			client.setQueryData(settingsQueryKey, next);
			void client.invalidateQueries({
				predicate: (query) => query.queryKey[0] !== settingsQueryKey[0],
			});
			setError("");
			setNotice(
				next.restart_required
					? "Settings changed while applying. Review the latest values and apply again."
					: "",
			);
		},
		onError: (reason) => {
			setError(
				reason instanceof Error ? reason.message : "Unable to apply settings.",
			);
			setNotice("");
			void query.refetch();
		},
	});
	const reconnectMutation = useMutation({
		mutationFn: (input: { serverId: string; data: SettingsReadDTO }) =>
			reconnectMcpServer(
				{
					global: input.data.scopes.global.revision,
					project: input.data.scopes.project.revision,
				},
				input.serverId,
			),
		onMutate: () => client.cancelQueries({ queryKey: settingsQueryKey }),
		onSuccess: async (next) => {
			await client.cancelQueries({ queryKey: settingsQueryKey });
			client.setQueryData(settingsQueryKey, next);
			setError("");
			setNotice("MCP connection status updated.");
		},
		onError: (reason) => {
			setError(
				reason instanceof Error
					? reason.message
					: "Unable to reconnect MCP server.",
			);
			setNotice("");
			void query.refetch();
		},
	});
	const refreshProvidersMutation = useMutation({
		mutationFn: (providerId?: string) => refreshProviders(providerId),
		onMutate: () => client.cancelQueries({ queryKey: settingsQueryKey }),
		onSuccess: async (next, providerId) => {
			await client.cancelQueries({ queryKey: settingsQueryKey });
			client.setQueryData(settingsQueryKey, next);
			setError("");
			const catalog = next.provider_catalog ?? {};
			if (providerId) {
				const entry = catalog[providerId];
				setNotice(
					entry?.error
						? `Refreshed ${entry.label ?? providerId} with an error: ${entry.error}`
						: `Refreshed ${entry?.label ?? providerId} (${entry?.models.length ?? 0} models).`,
				);
			} else {
				const failed = Object.values(catalog).filter(
					(entry) => entry.admitted !== false && Boolean(entry.error),
				);
				setNotice(
					failed.length > 0
						? `Provider model lists refreshed with ${failed.length} error(s). Check provider status below.`
						: "Provider model lists refreshed.",
				);
			}
		},
		onError: (reason) => {
			setError(
				reason instanceof Error
					? reason.message
					: "Unable to refresh provider models.",
			);
			setNotice("");
		},
	});
	const refreshingProviderId = refreshProvidersMutation.isPending
		? (refreshProvidersMutation.variables ?? "__all__")
		: null;
	const sessionMutation = useMutation({
		mutationFn: ({ action, sessionId }: { action: "stop" | "refresh"; sessionId: string }) =>
			action === "stop" ? stopSessionMcpRuntime(sessionId) : refreshSessionSkillCatalog(sessionId),
		onMutate: () => { setError(""); setNotice(""); },
		onSuccess: async (_, { action, sessionId }) => {
			await Promise.all([
				client.invalidateQueries({ queryKey: settingsQueryKey }),
				client.invalidateQueries({ queryKey: ["read", sessionId] }),
			]);
			setNotice(action === "stop" ? "Stopped active MCP servers." : "Skill catalog refreshed.");
		},
		onError: reason => setError(reason.message),
	});
	const { sessionId } = props;
	const busy =
		sessionMutation.isPending ||
		mutation.isPending ||
		applyMutation.isPending ||
		reconnectMutation.isPending ||
		refreshProvidersMutation.isPending ||
		data?.runtime?.state === "applying";

	useEffect(() => {
		searchRef.current?.focus();
	}, []);
	useEffect(() => {
		try {
			sessionStorage.setItem("nimblings.settings.scope", scope);
		} catch {
			/* Browser-local preference is optional. */
		}
	}, [scope]);
	useEffect(() => {
		if (!dirty) return;
		const onUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", onUnload);
		return () => window.removeEventListener("beforeunload", onUnload);
	}, [dirty]);
	useEffect(() => {
		if (confirmClose) closeRef.current?.focus();
	}, [confirmClose]);

	function changeFieldForScope(
		targetScope: SettingsScope,
		key: string,
		draft: SettingDraft,
	) {
		if (!data || busy) return;
		setDrafts((previous) => ({
			...previous,
			[targetScope]: {
				revision:
					previous[targetScope].revision ?? data.scopes[targetScope].revision,
				fields: { ...previous[targetScope].fields, [key]: draft },
			},
		}));
		setError("");
		setNotice("");
	}
	function changeField(key: string, draft: SettingDraft) {
		changeFieldForScope(scope, key, draft);
	}
	const hasPendingSettings = Boolean(data?.restart_required || data?.runtime?.state === "pending");
	const showsApply = hasPendingSettings || applyMutation.isPending || data?.runtime?.state === "applying";
	const normalizedSearch = search.trim().toLowerCase();
	const visibleSections = sections.filter(
		(item) => normalizedSearch || item.id === section,
	);
	const match = (field: SettingsFieldDTO) =>
		!normalizedSearch ||
		[field.label, field.description, field.key]
			.join(" ")
			.toLowerCase()
			.includes(normalizedSearch);
	const appearanceMatches = !normalizedSearch || appearanceSearchText.includes(normalizedSearch);
	const resultCount = (data?.fields.filter(match).length ?? 0) + (normalizedSearch && appearanceMatches ? 1 : 0);
	// Appearance is browser-local and Setup Guide manages its own save/apply flow.
	const showsServerSettings = normalizedSearch
		? (data?.fields.some(match) ?? false)
		: section !== "appearance" && section !== "setup";
	const activeSection =
		sections.find((item) => item.id === section) ?? sections[0];
	return (
		<section className="settings-page" aria-label="Settings">
			<header className="settings-header">
				<button
					type="button"
					className="text-button settings-back"
					disabled={busy}
					onClick={() => (dirty ? setConfirmClose(true) : props.onClose())}
				>
					<ArrowLeft size={16} /> Workspace
				</button>
				<div className="settings-heading">
					<Settings2 size={18} />
					<h1>Settings</h1>
				</div>
				{/* Appearance takes effect at once in this browser; Save and Apply belong to the server settings. */}
				{showsServerSettings ? (
					<div className="settings-header-actions">
						<div className="settings-action-status">
							<SettingsRuntimeStatus
								data={data}
								scope={scope}
								dirty={count}
								saving={mutation.isPending}
								applying={applyMutation.isPending}
							/>
							{showsApply && dirty ? (
								<p id="settings-apply-blocked" className="settings-actions-help">
									Save or discard all unsaved changes before applying
								</p>
							) : null}
							{error ? (
								<span role="alert" className="settings-error-text">
									{error}
								</span>
							) : notice ? (
								<span className="settings-saved" role="status">
									{notice}
								</span>
							) : null}
						</div>
						{count ? (
							<>
								<button
									type="button"
									className="text-button"
									disabled={!count || busy}
									onClick={() => {
										setDrafts((previous) => ({
											...previous,
											[scope]: emptyDraft(),
										}));
										setError("");
										setNotice("");
									}}
								>
									Discard
								</button>
								<button
									type="button"
									className="text-button"
									title={`Save ${scope === "global" ? "Global" : "Project"} changes`}
									disabled={!data || !count || busy}
									onClick={() => {
										if (data) mutation.mutate({ scope, draft: current, data });
									}}
								>
									{mutation.isPending ? (
										<LoaderCircle size={15} className="settings-spinner" />
									) : (
										<Save size={15} />
									)}
									{mutation.isPending ? "Saving…" : "Save"}
								</button>
							</>
						) : null}
						{showsApply ? (
							<button
								type="button"
								className="primary-button"
								aria-describedby={dirty ? "settings-apply-blocked" : undefined}
								disabled={
									!data ||
									Boolean(dirty) ||
									busy ||
									!hasPendingSettings ||
									!data.runtime?.apply_supported
								}
								title={
									dirty
										? "Save or discard all unsaved changes before applying"
										: data?.runtime?.apply_supported
											? "Apply saved Global and Project settings to this running host"
											: "This host requires a restart to apply settings"
								}
								onClick={() => {
									if (data) applyMutation.mutate(data);
								}}
							>
								{applyMutation.isPending ? (
									<LoaderCircle size={15} className="settings-spinner" />
								) : (
									<Play size={15} />
								)}
								{applyMutation.isPending || data?.runtime?.state === "applying"
									? "Applying…"
									: "Apply"}
							</button>
						) : null}
					</div>
				) : null}
			</header>
			<div className="settings-layout">
				<aside className="settings-sidebar">
					<label className="settings-search">
						<Search size={16} aria-hidden="true" />
						<input
							ref={searchRef}
							type="search"
							aria-label="Search settings"
							placeholder="Search settings…"
							value={search}
							onChange={(event) => {
								setSearch(event.target.value);
								scrollRef.current?.scrollTo({ top: 0 });
							}}
						/>
					</label>
					<div className="settings-nav-label">PREFERENCES</div>
					<nav aria-label="Settings categories">
						{sections.map((item) => (
							<button
								type="button"
								key={item.id}
								className={`settings-nav-item${section === item.id && !normalizedSearch ? " active" : ""}`}
								aria-current={
									section === item.id && !normalizedSearch ? "page" : undefined
								}
								onClick={() => {
									setSection(item.id);
									if (notice === "Skill catalog refreshed.") setNotice("");
									if (item.id === "attachments") {
										setScope("global");
										setModelsTab("global");
									}
									setSearch("");
									scrollRef.current?.scrollTo({ top: 0 });
								}}
							>
								<item.icon size={17} />
								{item.title}
							</button>
						))}
					</nav>
					<div className="settings-sidebar-foot">
						<span className="settings-nav-label">CONFIGURATION ORDER</span>
						<p>
							Built-in defaults <span>→</span> Global <span>→</span> Project
						</p>
						<small>
							Project values take priority.
							<br />
							Use Inherit to follow Global.
						</small>
					</div>
				</aside>
				<div className="settings-main">
					{showsServerSettings ? <div className="settings-scope-bar">
						<fieldset
							className="settings-scope-tabs"
							aria-label="Configuration scope"
						>
							{section === "models" && !normalizedSearch ? (
								<button
									type="button"
									key="providers"
									aria-pressed={modelsTab === "providers"}
									className={modelsTab === "providers" ? "selected" : ""}
									disabled={busy}
									onClick={() => {
										setModelsTab("providers");
										setScope("global");
										setError("");
										setNotice("");
									}}
								>
									<Server size={15} />
									Providers & Proxies
								</button>
							) : null}
							{(["global", "project"] as const).map((item) => {
								const isSelected =
									section === "models" && !normalizedSearch
										? modelsTab === item
										: scope === item;
								return (
									<button
										type="button"
										key={item}
										aria-pressed={isSelected}
										className={isSelected ? "selected" : ""}
										disabled={busy || (item === "project" && section === "attachments" && !normalizedSearch)}
										onClick={() => {
											setScope(item);
											setModelsTab(item);
											setError("");
											setNotice("");
										}}
									>
										{item === "global" ? (
											<Globe2 size={15} />
										) : (
											<FolderOpen size={15} />
										)}
										{item === "global" ? "Global" : "Project"}
										{Object.keys(drafts[item].fields).length ? (
											<span
												className="settings-draft-dot"
												role="img"
												aria-label="Unsaved changes"
											/>
										) : null}
									</button>
								);
							})}
						</fieldset>
						<span className="settings-scope-description">
							{section === "models" && !normalizedSearch && modelsTab === "providers"
								? "Configure network proxies, Local OAuth, custom URLs, API keys, and model aliases"
								: scope === "global"
									? "Global defaults for all projects"
									: "Inherit Global unless overridden in this project"}
						</span>
					</div> : null}
					<div className="settings-scroll" ref={scrollRef}>
						<div className="settings-content">
							{data && showsServerSettings ? (
								<details className="settings-file-location">
									<summary>Where is this saved?</summary>
									<div className="settings-file">
										<FolderOpen size={13} aria-hidden="true" />
										<span title={data.scopes[scope].path}>
											{data.scopes[scope].path}
										</span>
										{!data.scopes[scope].exists ? (
											<small>Created on save</small>
										) : null}
									</div>
								</details>
							) : null}
							<div className="settings-page-title">
								<h2>
									{normalizedSearch ? "Search results" : activeSection.title}
								</h2>
								<p>
									{normalizedSearch
										? `${resultCount} settings match “${search.trim()}”`
										: activeSection.subtitle}
								</p>
							</div>
							{query.isLoading ? (
								<div className="settings-loading">
									<LoaderCircle size={18} className="settings-spinner" />{" "}
									Loading settings…
								</div>
							) : null}
							{query.error ? (
								<div role="alert" className="settings-error">
									{query.error instanceof Error
										? query.error.message
										: "Unable to load settings."}
									<button
										type="button"
										className="text-button"
										onClick={() => query.refetch()}
									>
										Try again
									</button>
								</div>
							) : null}
							{data?.notices
								?.filter((item) => !/restart|saved settings apply/i.test(item))
								.map((item) => (
									<p className="settings-bottom-note" key={item}>
										{item}
									</p>
								))}
							{visibleSections.map((item) => {
								if (item.id === "setup") {
									if (normalizedSearch) return null;
									return (
										<div className="settings-section" key={item.id}>
											<SetupGuide
												settings={data}
												onOpenAdvancedModels={() => {
													setSection("models");
													setModelsTab("providers");
													setScope("global");
												}}
												onFinished={props.onClose}
											/>
										</div>
									);
								}
								if (item.id === "appearance") {
									return appearanceMatches ? (
										<div className="settings-section" key={item.id}>
											{normalizedSearch ? (
												<h3 className="settings-search-section">
													<item.icon size={16} /> {item.title}
												</h3>
											) : null}
											<AppearanceSettings />
										</div>
									) : null;
								}
								const fields =
									data?.fields.filter(
										(field) => field.section === item.id && match(field),
									) ?? [];
								if (item.id === "attachments") return !normalizedSearch || fields.length ? <AttachmentPolicyNote key={item.id} /> : null;
								if (!fields.length) return null;
								return (
									<div className="settings-section" key={item.id}>
										{normalizedSearch ? (
											<h3 className="settings-search-section">
												<item.icon size={16} /> {item.title}
											</h3>
										) : null}
										{!sessionId && (item.id === "skills" || item.id === "mcp") &&
											<p className="settings-bottom-note">{item.id === "skills" ? "Refresh Skills" : "Stop MCP"} is available when a Session is open.</p>}
										{item.id === "images" ? <ImageProtocolNote /> : null}
										{item.id === "mcp" ? (
											<McpRuntimeStatus
												runtime={data?.mcp_runtime}
												stopBusy={busy}
												onStop={sessionId ? () => sessionMutation.mutate({ action: "stop", sessionId }) : undefined}
												disabled={
													busy ||
													Boolean(dirty) ||
													data?.restart_required ||
													!data
												}
												pendingServerId={
													reconnectMutation.isPending
														? reconnectMutation.variables.serverId
														: undefined
												}
												onReconnect={(serverId) => {
													if (data)
														reconnectMutation.mutate({ serverId, data });
												}}
											/>
										) : null}
										{item.id === "skills" && data?.skill_paths ? (
											<div className="settings-skill-paths">
												<strong>Default skill folders</strong>
												{sessionId && (
													<button type="button" className="text-button" disabled={busy}
														onClick={() => sessionMutation.mutate({ action: "refresh", sessionId })}>
														Refresh Skills
													</button>
												)}
												<p>
													Global <code>{data.skill_paths.global}</code>
												</p>
												<p>
													Project <code>{data.skill_paths.project}</code>
												</p>
												<p>
													Project local <code>{data.skill_paths.projectLocal}</code>
												</p>
												<span>
													These folders are enabled by default. Place each skill
													in its own folder with a SKILL.md file.
												</span>
											</div>
										) : null}
										{item.id === "models" && data ? (() => {
											const isProviderOrProxyField = (key: string) =>
												key === "models.proxies" ||
												key === "models.default_proxy_id" ||
												key === "models.custom_providers" ||
												key === "models.aliases" ||
												key.startsWith("models.providers.");
											const hasProviderOrProxyMatch = fields.some((f) =>
												isProviderOrProxyField(f.key),
											);
											const hasProjectModelMatch = fields.some(
												(f) => !isProviderOrProxyField(f.key) || f.key.startsWith("models.providers."),
											);
											if (normalizedSearch && scope === "project" && hasProviderOrProxyMatch) {
												return (
													<div className="mw-stack">
														<div className="settings-note" role="note">
															<span>
																Custom providers and network proxies are managed in Global settings.
															</span>
															<button
																type="button"
																className="text-button"
																onClick={() => {
																	setScope("global");
																	setModelsTab("providers");
																	setError("");
																	setNotice("");
																}}
															>
																Switch to Global
															</button>
														</div>
														{hasProjectModelMatch ? (
															<ModelsWorkbench
																tab="project"
																data={data}
																globalDrafts={drafts.global.fields}
																projectDrafts={drafts.project.fields}
																busy={busy}
																refreshingProviders={refreshProvidersMutation.isPending}
																refreshingProviderId={refreshingProviderId}
																onChangeField={changeFieldForScope}
																onRefreshProviders={(providerId) =>
																	refreshProvidersMutation.mutate(providerId)
																}
															/>
														) : null}
													</div>
												);
											}
											return (
												<ModelsWorkbench
													tab={
														normalizedSearch
															? hasProviderOrProxyMatch
																? "providers"
																: scope === "project"
																	? "project"
																	: "global"
															: modelsTab
													}
													data={data}
													globalDrafts={drafts.global.fields}
													projectDrafts={drafts.project.fields}
													busy={busy}
													refreshingProviders={refreshProvidersMutation.isPending}
													refreshingProviderId={refreshingProviderId}
													onChangeField={changeFieldForScope}
													onRefreshProviders={(providerId) =>
														refreshProvidersMutation.mutate(providerId)
													}
												/>
											);
										})() : groupFields(fields).map((group) => (
											<SettingsGroup
												key={group.name}
												name={group.name}
												note={group.note}
												expanded={Boolean(normalizedSearch)}
											>
												{group.fields.map((field) => (
													<SettingsField
														key={`${scope}:${field.key}`}
														field={field}
														scope={scope}
														draft={current.fields[field.key]}
														disabled={
															busy ||
															(scope !== "global" &&
																(field.key === "models.proxies" ||
																	field.key === "models.default_proxy_id" ||
																	field.key.endsWith(".proxy_id")))
														}
														onChange={(draft) => changeField(field.key, draft)}
													/>
												))}
											</SettingsGroup>
										))}
										{item.id === "models" ? (
											<p className="settings-bottom-note">
												Use your Codex login or enter an API Key. Existing
												environment-based keys continue to work.
											</p>
										) : null}
									</div>
								);
							})}
							{normalizedSearch && data && !resultCount ? (
								<div className="settings-empty">
									<Search size={24} />
									<h3>No settings found</h3>
									<p>Try “model”, “image”, “skills” or “limits”.</p>
									<button
										type="button"
										className="text-button"
										onClick={() => {
											setSearch("");
											scrollRef.current?.scrollTo({ top: 0 });
										}}
									>
										Clear search
									</button>
								</div>
							) : null}
							{confirmClose ? (
								<div className="settings-close-question" role="alert">
									<strong>You have unsaved settings.</strong>
									<span>
										Save each scope, or discard your edits to return to the
										workspace.
									</span>
									<div>
										<button
											ref={closeRef}
											type="button"
											className="text-button"
											onClick={() => setConfirmClose(false)}
										>
											Keep editing
										</button>
										<button
											type="button"
											className="text-button"
											onClick={props.onClose}
										>
											Discard and leave
										</button>
									</div>
								</div>
							) : null}
						</div>
					</div>

				</div>
			</div>
		</section>
	);
}

export function AttachmentPolicyNote() {
	const [open, setOpen] = useState(false);
	const storage = useQuery({ queryKey: qk.workspaceStorage, queryFn: workspaceClient.fetchWorkspaceStorage, enabled: open, retry: false });
	return <>
		<p className="settings-bottom-note">
			Session attachments are kept until you delete them. The Workspace start page reminds you when a file is over 20 days old
			or when twice the total artifact size exceeds free disk space. Deletion is permanent. There is no Trash.
		</p>
		<button type="button" className="text-button" onClick={() => setOpen(true)}>Open Workspace Storage Manager</button>
		{open && <WorkspaceStorageModal data={storage.data} error={storage.isError}
			retry={() => void storage.refetch()} close={() => setOpen(false)} />}
	</>;
}
