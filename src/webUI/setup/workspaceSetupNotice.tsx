import { ArrowRight, CheckCircle2, Globe2, KeyRound, Sparkles } from "lucide-react";
import { useState } from "react";
import type { WorkspaceSetupSummaryDTO } from "../../server";
import "./setup.css";

export function WorkspaceSetupNotice(props: {
	setup?: WorkspaceSetupSummaryDTO;
	onOpenSetupGuide: () => void;
}) {
	const [dismissed, setDismissed] = useState(false);
	const setup = props.setup;
	if (!setup?.needs_setup || dismissed) return null;

	const detectedLogins = setup.detected_local_logins;
	const detectedKeys = setup.detected_env_keys;
	const hasDetections =
		setup.detected_proxy_count > 0 ||
		detectedLogins.length > 0 ||
		detectedKeys.length > 0;

	return (
		<section
			className="setup-workspace-notice"
			aria-label="First-time setup guide"
		>
			<div className="setup-workspace-notice-head">
				<span className="setup-workspace-badge">
					<Sparkles size={14} /> First-time setup
				</span>
				<h3>Configure your proxy and model providers in Settings</h3>
				<p className="muted">
					{setup.global_config_exists
						? "No model providers have been added yet. Choose which detected local logins or API keys Nimblings is allowed to use."
						: "Nimblings has not been configured on this machine yet. Nothing is enabled automatically—choose your network proxy and which detected providers to add."}
				</p>
			</div>

			{hasDetections ? (
				<div className="setup-workspace-detections">
					<div className="setup-workspace-detections-label">
						Detected on this host (not added until you confirm):
					</div>
					<ul className="setup-workspace-detection-list">
						{setup.detected_proxy_count > 0 ? (
							<li>
								<Globe2 size={14} />
								<span>
									{setup.detected_proxy_count === 1
										? "1 proxy environment variable detected"
										: `${setup.detected_proxy_count} proxy environment variables detected`}
								</span>
							</li>
						) : null}
						{detectedLogins.map((item) => (
							<li key={item.id}>
								<CheckCircle2 size={14} />
								<span>
									{item.label}
									{item.status === "expired" ? " (expired — re-login needed)" : ""}
								</span>
							</li>
						))}
						{detectedKeys.map((item) => (
							<li key={item.id}>
								<KeyRound size={14} />
								<span>{item.label}</span>
							</li>
						))}
					</ul>
				</div>
			) : (
				<p className="setup-workspace-empty-note">
					No local logins or proxy environment variables were detected. Open Settings to configure a proxy, sign in with <code>codex login</code>, or add an API key.
				</p>
			)}

			<div className="setup-workspace-actions">
				<button
					type="button"
					className="primary-button"
					onClick={props.onOpenSetupGuide}
				>
					Open Setup Guide in Settings <ArrowRight size={15} />
				</button>
				<button
					type="button"
					className="text-button"
					onClick={() => setDismissed(true)}
				>
					Maybe later
				</button>
			</div>
		</section>
	);
}
