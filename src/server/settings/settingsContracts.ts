export type SettingsScope = "global" | "project";
export type SettingsRevisions = Record<SettingsScope, string>;
export type SettingsFieldDTO = SettingsFieldDefinition & {
	global_value?: SettingsValue;
	project_value?: SettingsValue;
	project_local_value?: SettingsValue;
	project_local_override?: boolean;
	effective_value: SettingsValue | null;
	global_effective_value: SettingsValue | null;
	global_inherited_value: SettingsValue | null;
	project_inherited_value: SettingsValue | null;
	source: "default" | SettingsScope | "project_local";
	credential_status?: "configured" | "not_set" | "codex_login" | "claude_oauth";
	global_secret_set?: boolean;
	project_secret_set?: boolean;
	global_credential_status?: "configured" | "not_set" | "codex_login" | "claude_oauth";
	project_inherited_credential_status?:
		| "configured"
		| "not_set"
		| "codex_login"
		| "claude_oauth";
};
export type ProviderCatalogModelDTO = {
	value: string;
	label: string;
	supported_reasoning_efforts?: string[];
	default_reasoning_effort?: string | null;
};
export type ProviderCatalogSource =
	| "live"
	| "memory_cache"
	| "local_cache"
	| "preset"
	| "none";
export type ProviderCatalogState =
	| "idle"
	| "ready"
	| "stale"
	| "error"
	| "unavailable";
export type ProviderCatalogEntryDTO = {
	id: string;
	label: string;
	kind: "builtin" | "custom";
	protocol: "openai_responses" | "anthropic_messages";
	auth_status: "configured" | "not_set" | "codex_login" | "claude_oauth";
	base_url?: string;
	models: ProviderCatalogModelDTO[];
	error?: string;
	admitted?: boolean;
	catalog_state?: ProviderCatalogState;
	catalog_source?: ProviderCatalogSource;
	last_attempt_at?: string;
	last_success_at?: string;
	proxy_mode?: "system" | "direct" | "proxy";
	proxy_label?: string;
};
export type SettingsReadDTO = {
	attachment_retention?: import("../../config").EffectiveAttachmentRetention;
	attachment_sweep?: import("../../config").AttachmentSweepStatus;
	status: "ok";
	skill_paths?: { global: string; projectLocal: string; project: string };
	scopes: Record<
		SettingsScope,
		{ path: string; exists: boolean; revision: string }
	>;
	fields: SettingsFieldDTO[];
	provider_catalog?: Record<string, ProviderCatalogEntryDTO>;
	mcp_runtime?: { servers: { server_id: string; state: string; transport_kind: string; tool_count: number; error_code?: string }[] };
	restart_required: boolean;
	runtime?: {
		state: "applied" | "pending" | "applying";
		active_revisions: SettingsRevisions;
		apply_supported: boolean;
	};
	notices?: string[];
};
export type SettingsChangeDTO =
	| { key: string; value: SettingsValue; reset?: never }
	| { key: string; reset: true; value?: never };
export type SettingsSaveDTO = {
	revision: string;
	changes: SettingsChangeDTO[];
};
import type { SettingsFieldDefinition, SettingsValue } from "../../config";

export type { SettingsValue } from "../../config";
