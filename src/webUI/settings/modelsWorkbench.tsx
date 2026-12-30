import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { MODEL_REASONING_EFFORTS, effortDisplayName } from "../../core";
import type {
	ProviderCatalogEntryDTO,
	SettingsFieldDTO,
	SettingsReadDTO,
	SettingsScope,
} from "../../server";
import { ModelSelector, type ModelAliasOption } from "./modelSelector";
import { fieldInput, type SettingDraft } from "./settingsDraft";

export type ModelsTab = "providers" | "global" | "project";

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
};

type AliasDraft = {
	name: string;
	provider_id: string;
	model_id: string;
};

function parseJsonArray<T>(raw: unknown): T[] {
	if (typeof raw !== "string" || !raw.trim()) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as T[]) : [];
	} catch {
		return [];
	}
}

export function ModelsWorkbench(props: {
	tab: ModelsTab;
	data: SettingsReadDTO;
	globalDrafts: Record<string, SettingDraft>;
	projectDrafts: Record<string, SettingDraft>;
	busy: boolean;
	refreshingProviders: boolean;
	onChangeField: (targetScope: SettingsScope, key: string, draft: SettingDraft) => void;
	onRefreshProviders: () => void;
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
	const aliases = parseJsonArray<AliasDraft>(readVal("models.aliases", "global"));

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

	if (props.tab === "providers") {
		const openaiInfo = catalog.openai;
		const anthropicInfo = catalog.anthropic;

		return (
			<div className="mw-stack">
				<section className="mw-group" aria-label="Local OAuth Modes">
					<header className="mw-group-header">
						<div className="mw-group-header-copy">
							<h3>Local OAuth Modes (Built-in)</h3>
							<span>Always available side-by-side via your local machine logins. Add API keys or gateways below.</span>
						</div>
					</header>

					<div className="mw-oauth-grid">
						<div className="mw-oauth-cell">
							<div className="mw-row-head">
								<span className="mw-row-title">OpenAI (Local OAuth - Codex)</span>
								<span className={`mw-badge${openaiInfo?.auth_status === "codex_login" ? " is-ok" : ""}`}>
									{openaiInfo?.auth_status === "codex_login" ? "Ready" : "Local Codex"}
								</span>
							</div>
							<div className="mw-field-note">
								Uses <code>~/.codex/auth.json</code> · {openaiInfo?.models.length ?? 0} models
							</div>
						</div>

						<div className="mw-oauth-cell">
							<div className="mw-row-head">
								<span className="mw-row-title">Anthropic (Local OAuth - Claude)</span>
								<span className={`mw-badge${anthropicInfo?.auth_status === "claude_oauth" ? " is-ok" : ""}`}>
									{anthropicInfo?.auth_status === "claude_oauth" ? "Ready" : "Local Claude"}
								</span>
							</div>
							<div className="mw-field-note">
								Uses <code>~/.claude/.credentials.json</code> · {anthropicInfo?.models.length ?? 0} models
							</div>
						</div>
					</div>
				</section>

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
								disabled={props.busy || props.refreshingProviders}
								onClick={props.onRefreshProviders}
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
												update({ auth_source: e.target.value as "api_key" | "api_key_env" })
											}
										>
											<option value="api_key_env">Environment Variable</option>
											<option value="api_key">Direct API Key</option>
										</select>
									</label>
									{cp.auth_source === "api_key" ? (
										<label className="mw-field">
											<span>API Key</span>
											<input
												type="password"
												aria-label={`Provider ${index + 1} API key`}
												value={cp.api_key ?? ""}
												placeholder={cp.api_key_set ? "Key saved · enter to replace" : "sk-..."}
												disabled={props.busy}
												onChange={(e) => update({ api_key: e.target.value, clear_api_key: false })}
											/>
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
										</label>
									)}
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

	const scope: SettingsScope = props.tab === "project" ? "project" : "global";
	const isProject = scope === "project";
	const activeDrafts = isProject ? props.projectDrafts : props.globalDrafts;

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
