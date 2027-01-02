import type { SetupState } from "../../config";
import type { SettingsReadDTO, SettingsRevisions } from "../settings/settingsContracts";

export type DetectedProxyCandidateDTO = {
	candidate_id: string;
	sources: string[];
	display_url: string;
	protocol: "http" | "https" | "socks5" | "socks5h" | "unsupported";
	has_credentials: boolean;
	importable: boolean;
	note?: string;
};

export type ProxyEnvironmentDiscoveryDTO = {
	candidates: DetectedProxyCandidateDTO[];
	no_proxy_detected: boolean;
	no_proxy_entries: number;
};

export type DetectedLocalAccessId =
	| "codex_chatgpt"
	| "claude_oauth"
	| "openai_api_key_env"
	| "anthropic_api_key_env";

export type DetectedLocalAccessDTO = {
	id: DetectedLocalAccessId;
	kind: "local_oauth" | "api_key_env";
	provider_id: "openai" | "anthropic";
	auth_source: "codex_chatgpt" | "claude_oauth" | "api_key_env";
	label: string;
	description: string;
	status: "ready" | "expired" | "missing";
	detected: boolean;
	admitted: boolean;
	env_var?: string;
	recommended?: boolean;
	note?: string;
};

export type SetupReadDTO = {
	status: "ok";
	state: SetupState;
	needs_setup: boolean;
	global_config_exists: boolean;
	has_config_diagnostics: boolean;
	has_admitted_provider: boolean;
	active_proxy_mode: "system" | "direct" | "proxy";
	active_proxy_id?: string;
	active_proxy_label?: string;
	proxy_discovery: ProxyEnvironmentDiscoveryDTO;
	local_access: DetectedLocalAccessDTO[];
	revisions: SettingsRevisions;
};

export type SetupMutationResultDTO = {
	status: "ok";
	setup: SetupReadDTO;
	settings?: SettingsReadDTO;
	apply_error?: string;
};

export type WorkspaceSetupSummaryDTO = {
	state: SetupState;
	needs_setup: boolean;
	global_config_exists: boolean;
	has_admitted_provider: boolean;
	detected_proxy_count: number;
	detected_local_logins: {
		id: DetectedLocalAccessId;
		label: string;
		status: "ready" | "expired";
		admitted: boolean;
	}[];
	detected_env_keys: {
		id: DetectedLocalAccessId;
		label: string;
		admitted: boolean;
	}[];
};
