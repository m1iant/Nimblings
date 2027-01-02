import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	AlertTriangle,
	ArrowRight,
	Check,
	CheckCircle2,
	Globe2,
	KeyRound,
	LoaderCircle,
	Play,
	Plus,
	RefreshCw,
	ShieldCheck,
	X,
} from "lucide-react";
import { useState } from "react";
import type {
	DetectedLocalAccessDTO,
	SettingsReadDTO,
	SetupReadDTO,
} from "../../server";
import {
	refreshProviders,
	saveSettings,
	settingsQueryKey,
} from "../settings/settingsClient";
import {
	completeSetup,
	discoverSetup,
	importHostProxy,
	readSetup,
	setupQueryKey,
} from "./setupClient";
import "./setup.css";

type SetupStep = "network" | "models" | "finish";

export function SetupGuide(props: {
	settings?: SettingsReadDTO;
	onOpenAdvancedModels: () => void;
	onFinished: () => void;
}) {
	const client = useQueryClient();
	const [step, setStep] = useState<SetupStep>("network");
	const [manualProxyUrl, setManualProxyUrl] = useState("");
	const [manualProxyLabel, setManualProxyLabel] = useState("Global proxy");
	const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

	const setupQuery = useQuery({
		queryKey: setupQueryKey,
		queryFn: ({ signal }) => readSetup(signal),
		retry: false,
	});

	const setup = setupQuery.data;

	const syncAfterMutation = (nextSetup?: SetupReadDTO, nextSettings?: SettingsReadDTO) => {
		if (nextSetup) client.setQueryData(setupQueryKey, nextSetup);
		else void client.invalidateQueries({ queryKey: setupQueryKey });
		if (nextSettings) client.setQueryData(settingsQueryKey, nextSettings);
		else void client.invalidateQueries({ queryKey: settingsQueryKey });
		void client.invalidateQueries({ queryKey: ["workspace", "bootstrap"] });
	};

	const discoverMutation = useMutation({
		mutationFn: () => discoverSetup(),
		onSuccess: (next) => {
			syncAfterMutation(next);
			setFeedback({ kind: "ok", text: "Re-scanned host proxy environment and local logins." });
		},
		onError: (err) => {
			setFeedback({
				kind: "error",
				text: err instanceof Error ? err.message : "Unable to re-detect host environment.",
			});
		},
	});

	const importProxyMutation = useMutation({
		mutationFn: (input: { candidateId: string; revision: string }) =>
			importHostProxy({
				revision: input.revision,
				candidate_id: input.candidateId,
				set_as_global_default: true,
			}),
		onSuccess: (result) => {
			syncAfterMutation(result.setup, result.settings);
			setFeedback({ kind: "ok", text: "Imported detected proxy as Global default." });
		},
		onError: (err) => {
			setFeedback({
				kind: "error",
				text: err instanceof Error ? err.message : "Unable to import proxy.",
			});
		},
	});

	const proxyModeMutation = useMutation({
		mutationFn: async (input: {
			revision: string;
			mode: "system" | "direct" | "manual";
		}) => {
			if (input.mode === "system") {
				return saveSettings("global", input.revision, [
					{ key: "models.default_proxy_id", reset: true },
				]);
			}
			if (input.mode === "direct") {
				return saveSettings("global", input.revision, [
					{ key: "models.default_proxy_id", value: "direct" },
				]);
			}
			const url = manualProxyUrl.trim();
			if (!url) throw new Error("Enter a proxy URL such as http://127.0.0.1:7890.");
			const result = await importHostProxy({
				revision: input.revision,
				url,
				label: manualProxyLabel.trim() || "Global proxy",
				set_as_global_default: true,
			});
			return result.settings;
		},
		onSuccess: async (nextSettings) => {
			syncAfterMutation(undefined, nextSettings);
			await setupQuery.refetch();
			setFeedback({ kind: "ok", text: "Saved global network proxy setting." });
		},
		onError: (err) => {
			setFeedback({
				kind: "error",
				text: err instanceof Error ? err.message : "Unable to update proxy setting.",
			});
		},
	});

	const toggleAccessMutation = useMutation({
		mutationFn: async (input: {
			item: DetectedLocalAccessDTO;
			admit: boolean;
			revision: string;
			hasOtherDefault: boolean;
		}) => {
			const { item, admit, revision } = input;
			const changes: (
				| { key: string; value: string | boolean }
				| { key: string; reset: true }
			)[] = [];
			if (item.kind === "local_oauth") {
				changes.push({
					key: `models.providers.${item.provider_id}.local_oauth_enabled`,
					value: admit,
				});
				if (admit) {
					changes.push({
						key: `models.providers.${item.provider_id}.auth_source`,
						value: item.auth_source,
					});
					changes.push({
						key: `models.providers.${item.provider_id}.api_key_env`,
						reset: true,
					});
					changes.push({
						key: `models.providers.${item.provider_id}.base_url`,
						reset: true,
					});
					if (item.provider_id === "anthropic") {
						const existingModel = props.settings?.fields.find(
							(f) => f.key === "models.providers.anthropic.model_id",
						)?.effective_value;
						if (typeof existingModel !== "string" || !existingModel.trim()) {
							changes.push({
								key: "models.providers.anthropic.model_id",
								value: "claude-sonnet-4-6",
							});
						}
					}
					if (!input.hasOtherDefault) {
						changes.push({
							key: "models.default_provider_id",
							value: item.provider_id,
						});
					}
				} else {
					const currentAuth = props.settings?.fields.find(
						(f) => f.key === `models.providers.${item.provider_id}.auth_source`,
					)?.global_effective_value;
					if (
						currentAuth === item.auth_source ||
						currentAuth === undefined ||
						currentAuth === null
					) {
						changes.push({
							key: `models.providers.${item.provider_id}.auth_source`,
							value: "unavailable",
						});
					}
				}
			} else {
				if (admit) {
					changes.push({
						key: `models.providers.${item.provider_id}.local_oauth_enabled`,
						value: false,
					});
					changes.push({
						key: `models.providers.${item.provider_id}.auth_source`,
						value: "api_key_env",
					});
					changes.push({
						key: `models.providers.${item.provider_id}.api_key`,
						reset: true,
					});
					if (item.env_var) {
						changes.push({
							key: `models.providers.${item.provider_id}.api_key_env`,
							value: item.env_var,
						});
					}
					if (item.provider_id === "anthropic") {
						const existingModel = props.settings?.fields.find(
							(f) => f.key === "models.providers.anthropic.model_id",
						)?.effective_value;
						if (typeof existingModel !== "string" || !existingModel.trim()) {
							changes.push({
								key: "models.providers.anthropic.model_id",
								value: "claude-sonnet-4-6",
							});
						}
					}
					if (!input.hasOtherDefault) {
						changes.push({
							key: "models.default_provider_id",
							value: item.provider_id,
						});
					}
				} else {
					changes.push({
						key: `models.providers.${item.provider_id}.local_oauth_enabled`,
						value: false,
					});
					changes.push({
						key: `models.providers.${item.provider_id}.auth_source`,
						value: "unavailable",
					});
					changes.push({
						key: `models.providers.${item.provider_id}.api_key_env`,
						reset: true,
					});
				}
			}
			const saved = await saveSettings("global", revision, changes);
			if (admit) {
				return refreshProviders(item.provider_id);
			}
			return saved;
		},
		onSuccess: async (nextSettings, vars) => {
			syncAfterMutation(undefined, nextSettings);
			await setupQuery.refetch();
			const entry = nextSettings.provider_catalog?.[vars.item.provider_id];
			if (vars.admit && entry?.error) {
				setFeedback({
					kind: "error",
					text: `Added ${vars.item.label}, but refreshing models failed: ${entry.error}`,
				});
			} else {
				setFeedback({
					kind: "ok",
					text: vars.admit
						? `Added ${vars.item.label} (${entry?.models.length ?? 0} models available).`
						: `Removed ${vars.item.label}. Nimblings will treat it as absent.`,
				});
			}
		},
		onError: (err) => {
			setFeedback({
				kind: "error",
				text: err instanceof Error ? err.message : "Unable to update provider access.",
			});
		},
	});

	const completeMutation = useMutation({
		mutationFn: (input: {
			revision: string;
			project_revision?: string;
			state: "completed" | "skipped";
			apply: boolean;
		}) => completeSetup(input),
		onSuccess: (result, vars) => {
			syncAfterMutation(result.setup, result.settings);
			if (result.apply_error) {
				setFeedback({
					kind: "error",
					text: `Setup saved, but Apply could not complete right now: ${result.apply_error}`,
				});
				return;
			}
			if (vars.state === "completed") {
				props.onFinished();
			} else {
				setFeedback({ kind: "ok", text: "Setup skipped. You can return here anytime." });
			}
		},
		onError: (err) => {
			setFeedback({
				kind: "error",
				text: err instanceof Error ? err.message : "Unable to finish setup.",
			});
		},
	});

	const busy =
		discoverMutation.isPending ||
		importProxyMutation.isPending ||
		proxyModeMutation.isPending ||
		toggleAccessMutation.isPending ||
		completeMutation.isPending;

	if (setupQuery.isError) {
		return (
			<div className="setup-banner is-error" role="alert">
				<AlertTriangle size={15} />
				<span>
					{setupQuery.error instanceof Error
						? setupQuery.error.message
						: "Unable to load Setup Guide."}
				</span>
				<button
					type="button"
					className="text-button"
					onClick={() => void setupQuery.refetch()}
				>
					Retry
				</button>
				<button
					type="button"
					className="text-button"
					onClick={props.onOpenAdvancedModels}
				>
					Open Models &amp; Providers
				</button>
			</div>
		);
	}

	if (setupQuery.isLoading || !setup) {
		return (
			<div className="setup-guide-loading" role="status">
				<LoaderCircle size={16} className="settings-spinner" />
				Scanning host environment…
			</div>
		);
	}

	const globalRevision =
		props.settings?.scopes.global.revision ?? setup.revisions.global;
	const projectRevision =
		props.settings?.scopes.project.revision ?? setup.revisions.project;
	const admittedAccess = setup.local_access.filter((item) => item.admitted);

	return (
		<section className="setup-guide" aria-label="Setup Guide">
			<header className="setup-guide-stepper">
				{(
					[
						["network", "1. Network & Proxy"],
						["models", "2. Models & Local Logins"],
						["finish", "3. Apply & Finish"],
					] as const
				).map(([id, label]) => (
					<button
						key={id}
						type="button"
						className={`setup-step-tab${step === id ? " active" : ""}`}
						onClick={() => {
							setStep(id);
							setFeedback(null);
						}}
					>
						{label}
					</button>
				))}
				<button
					type="button"
					className="text-button setup-redetect-btn"
					disabled={busy}
					onClick={() => discoverMutation.mutate()}
				>
					<RefreshCw size={13} className={discoverMutation.isPending ? "settings-spinner" : ""} />
					Re-detect host
				</button>
			</header>

			{setup.has_config_diagnostics ? (
				<div className="setup-banner is-error" role="alert">
					<AlertTriangle size={15} />
					<span>
						Your existing configuration file has validation errors. Repair it in Models &amp; Providers before applying setup changes.
					</span>
				</div>
			) : null}

			{feedback ? (
				<div
					className={`setup-banner ${feedback.kind === "error" ? "is-error" : "is-ok"}`}
					role={feedback.kind === "error" ? "alert" : "status"}
				>
					{feedback.kind === "error" ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
					<span>{feedback.text}</span>
				</div>
			) : null}

			{step === "network" ? (
				<section className="setup-card" aria-label="Network and Proxy setup">
					<div className="setup-card-head">
						<h3>
							<Globe2 size={16} /> Configure Network Proxy First
						</h3>
						<p className="muted">
							Configure your proxy before fetching remote model lists. Current global proxy:{" "}
							<strong>
								{setup.active_proxy_mode === "system"
									? "Follow host environment (system)"
									: setup.active_proxy_mode === "direct"
										? "Direct connection"
										: setup.active_proxy_label ?? setup.active_proxy_id}
							</strong>
							.
						</p>
					</div>

					{setup.proxy_discovery.candidates.length > 0 ? (
						<div className="setup-detected-list">
							<div className="setup-section-label">Detected proxy environment variables</div>
							{setup.proxy_discovery.candidates.map((candidate) => (
								<div key={candidate.candidate_id} className="setup-item-row">
									<div className="setup-item-copy">
										<strong>{candidate.display_url}</strong>
										<small>
											From {candidate.sources.join(", ")}
											{candidate.has_credentials ? " · includes credentials" : ""}
										</small>
										{candidate.note ? <small className="muted">{candidate.note}</small> : null}
									</div>
									<button
										type="button"
										className="primary-button"
										disabled={busy || !candidate.importable}
										onClick={() =>
											importProxyMutation.mutate({
												candidateId: candidate.candidate_id,
												revision: globalRevision,
											})
										}
									>
										Save as Global Proxy
									</button>
								</div>
							))}
							{setup.proxy_discovery.no_proxy_detected ? (
								<p className="setup-hint muted">
									Note: <code>NO_PROXY</code> ({setup.proxy_discovery.no_proxy_entries} entries) is set in the host environment. Keeping “Follow host environment” lets the runtime follow host environment rules; saving a Global Proxy applies it explicitly across launches.
								</p>
							) : null}
						</div>
					) : (
						<p className="setup-hint muted">
							No <code>HTTP_PROXY</code> / <code>HTTPS_PROXY</code> / <code>ALL_PROXY</code> environment variables were detected on this host.
						</p>
					)}

					<div className="setup-proxy-modes">
						<button
							type="button"
							className={`setup-choice-btn${setup.active_proxy_mode === "system" ? " selected" : ""}`}
							disabled={busy}
							onClick={() =>
								proxyModeMutation.mutate({ revision: globalRevision, mode: "system" })
							}
						>
							<strong>Follow host environment</strong>
							<small>Inherit proxy env vars from the Nimblings host process (default)</small>
						</button>
						<button
							type="button"
							className={`setup-choice-btn${setup.active_proxy_mode === "direct" ? " selected" : ""}`}
							disabled={busy}
							onClick={() =>
								proxyModeMutation.mutate({ revision: globalRevision, mode: "direct" })
							}
						>
							<strong>Direct connection</strong>
							<small>Bypass host proxy environment variables for model requests</small>
						</button>
					</div>

					<div className="setup-manual-proxy">
						<div className="setup-section-label">Or enter a global proxy manually</div>
						<div className="setup-manual-proxy-row">
							<input
								type="text"
								aria-label="Manual proxy label"
								placeholder="Label (e.g. Local proxy)"
								value={manualProxyLabel}
								disabled={busy}
								onChange={(e) => setManualProxyLabel(e.target.value)}
							/>
							<input
								type="text"
								aria-label="Manual proxy URL"
								placeholder="http://127.0.0.1:7890 or socks5://127.0.0.1:1080"
								value={manualProxyUrl}
								disabled={busy}
								onChange={(e) => setManualProxyUrl(e.target.value)}
							/>
							<button
								type="button"
								className="text-button"
								disabled={busy || !manualProxyUrl.trim()}
								onClick={() =>
									proxyModeMutation.mutate({ revision: globalRevision, mode: "manual" })
								}
							>
								Save proxy
							</button>
						</div>
					</div>

					<footer className="setup-card-foot">
						<button
							type="button"
							className="primary-button"
							onClick={() => {
								setStep("models");
								setFeedback(null);
							}}
						>
							Continue to Models <ArrowRight size={15} />
						</button>
					</footer>
				</section>
			) : null}

			{step === "models" ? (
				<section className="setup-card" aria-label="Models and Local Logins setup">
					<div className="setup-card-head">
						<h3>
							<KeyRound size={16} /> Choose Which Detected Models to Add
						</h3>
						<p className="muted">
							Nimblings never adds local logins or API keys without your confirmation. Anything you do not add is treated as absent until you add it manually.
						</p>
					</div>

					<div className="setup-detected-list">
						{setup.local_access.map((item) => {
							const catalogEntry = props.settings?.provider_catalog?.[item.provider_id];
							return (
								<div key={item.id} className="setup-item-row">
									<div className="setup-item-copy">
										<div className="setup-item-title-line">
											<strong>{item.label}</strong>
											<span
												className={`setup-pill ${
													item.admitted
														? "is-added"
														: item.detected
															? "is-detected"
															: "is-missing"
												}`}
											>
												{item.admitted
													? "Added"
													: item.status === "expired"
														? "Expired"
														: item.detected
															? "Detected · Not added"
															: "Not detected"}
											</span>
										</div>
										<small className="muted">{item.description}</small>
										{item.id === "codex_chatgpt" ? (
											<small className="muted">
												Also enables voice dictation. Audio is sent to ChatGPT for transcription only when you record and stop.
											</small>
										) : null}
										{item.note ? <small className="setup-item-note">{item.note}</small> : null}
										{item.admitted && catalogEntry ? (
											<small className="setup-catalog-meta">
												{catalogEntry.models.length} models · source:{" "}
												{catalogEntry.catalog_source ?? "preset"} · proxy:{" "}
												{catalogEntry.proxy_label ?? "System env"}
												{catalogEntry.error ? ` · error: ${catalogEntry.error}` : ""}
											</small>
										) : null}
									</div>
									<div className="setup-item-actions">
										{item.admitted ? (
											<button
												type="button"
												className="text-button"
												disabled={busy}
												onClick={() =>
													toggleAccessMutation.mutate({
														item,
														admit: false,
														revision: globalRevision,
														hasOtherDefault: admittedAccess.length > 1,
													})
												}
											>
												<X size={14} /> Do not use
											</button>
										) : (
											<button
												type="button"
												className="primary-button"
												disabled={busy || !item.detected || item.status === "expired"}
												onClick={() =>
													toggleAccessMutation.mutate({
														item,
														admit: true,
														revision: globalRevision,
														hasOtherDefault:
															setup.has_admitted_provider ||
															admittedAccess.length > 0,
													})
												}
											>
												<Plus size={14} /> Add
											</button>
										)}
									</div>
								</div>
							);
						})}
					</div>

					<div className="setup-advanced-row">
						<span className="muted">
							Want to add a custom OpenAI/Anthropic-compatible gateway or direct API key?
						</span>
						<button
							type="button"
							className="text-button"
							onClick={props.onOpenAdvancedModels}
						>
							Open Providers &amp; Proxies
						</button>
					</div>

					<footer className="setup-card-foot">
						<button
							type="button"
							className="text-button"
							onClick={() => {
								setStep("network");
								setFeedback(null);
							}}
						>
							Back to Proxy
						</button>
						<button
							type="button"
							className="primary-button"
							onClick={() => {
								setStep("finish");
								setFeedback(null);
							}}
						>
							Continue to Finish <ArrowRight size={15} />
						</button>
					</footer>
				</section>
			) : null}

			{step === "finish" ? (
				<section className="setup-card" aria-label="Finish setup">
					<div className="setup-card-head">
						<h3>
							<ShieldCheck size={16} /> Review &amp; Apply Setup
						</h3>
						<p className="muted">
							Apply your global configuration so the running Nimblings host uses your chosen proxy and providers right away.
						</p>
					</div>

					<dl className="setup-summary-list">
						<div>
							<dt>Global proxy</dt>
							<dd>
								{setup.active_proxy_mode === "system"
									? "Follow host environment (system)"
									: setup.active_proxy_mode === "direct"
										? "Direct connection"
										: setup.active_proxy_label ?? setup.active_proxy_id}
							</dd>
						</div>
						<div>
							<dt>Added providers</dt>
							<dd>
								{admittedAccess.length > 0
									? admittedAccess.map((item) => item.label).join(", ")
									: setup.has_admitted_provider
										? "Custom / API Key provider configured"
										: "None added yet (you can add providers anytime in Settings)"}
							</dd>
						</div>
						<div>
							<dt>Global config file</dt>
							<dd>
								{setup.global_config_exists ? "Present" : "Not created yet"}
							</dd>
						</div>
					</dl>

					<footer className="setup-card-foot">
						<button
							type="button"
							className="text-button"
							onClick={() => setStep("models")}
						>
							Back to Models
						</button>
						<div className="setup-foot-right">
							<button
								type="button"
								className="text-button"
								disabled={busy || setup.has_config_diagnostics}
								onClick={() =>
									completeMutation.mutate({
										revision: globalRevision,
										project_revision: projectRevision,
										state: "skipped",
										apply: false,
									})
								}
							>
								Skip for now
							</button>
							<button
								type="button"
								className="primary-button"
								disabled={busy || setup.has_config_diagnostics}
								onClick={() =>
									completeMutation.mutate({
										revision: globalRevision,
										project_revision: projectRevision,
										state: "completed",
										apply: true,
									})
								}
							>
								{completeMutation.isPending ? (
									<LoaderCircle size={15} className="settings-spinner" />
								) : setup.has_admitted_provider ? (
									<Play size={15} />
								) : (
									<Check size={15} />
								)}
								{setup.has_admitted_provider
									? "Apply & Start"
									: "Complete without models"}
							</button>
						</div>
					</footer>
				</section>
			) : null}
		</section>
	);
}
