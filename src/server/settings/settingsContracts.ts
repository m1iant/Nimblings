export type SettingsScope = "global" | "project";
export type SettingsRevisions = Record<SettingsScope, string>;
export type SettingsFieldDTO = SettingsFieldDefinition & {
	global_value?: SettingsValue;
	project_value?: SettingsValue;
	effective_value: SettingsValue | null;
	global_effective_value: SettingsValue | null;
	global_inherited_value: SettingsValue | null;
	project_inherited_value: SettingsValue | null;
	source: "default" | SettingsScope;
	credential_status?: "configured" | "not_set" | "codex_login";
	global_secret_set?: boolean;
	project_secret_set?: boolean;
	global_credential_status?: "configured" | "not_set" | "codex_login";
	project_inherited_credential_status?:
		| "configured"
		| "not_set"
		| "codex_login";
};
export type SettingsReadDTO = {
	status: "ok";
	skill_paths?: { global: string; project: string };
	scopes: Record<
		SettingsScope,
		{ path: string; exists: boolean; revision: string }
	>;
	fields: SettingsFieldDTO[];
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
