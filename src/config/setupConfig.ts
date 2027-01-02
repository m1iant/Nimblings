import type { ConfigDiagnostic } from "./configDiagnostic";
import { isConfigRecord } from "./configFiles";

export const SETUP_CONFIG_VERSION = 1;

export const SETUP_STATES = [
	"pending",
	"in_progress",
	"completed",
	"skipped",
] as const;

export type SetupState = (typeof SETUP_STATES)[number];

export type AuthoredSetupConfig = {
	version?: number;
	state?: SetupState;
	[key: string]: unknown;
};

export type ResolvedSetupConfig = {
	version: 1;
	state: SetupState;
	explicit: boolean;
};

export type ResolveSetupConfigResult = {
	config: ResolvedSetupConfig;
	diagnostics: ConfigDiagnostic[];
};

export function isSetupState(value: unknown): value is SetupState {
	return (
		typeof value === "string" &&
		(SETUP_STATES as readonly string[]).includes(value)
	);
}

export function resolveSetupConfig(raw: unknown): ResolveSetupConfigResult {
	const diagnostics: ConfigDiagnostic[] = [];
	if (raw === undefined) {
		return {
			config: {
				version: SETUP_CONFIG_VERSION,
				state: "pending",
				explicit: false,
			},
			diagnostics,
		};
	}
	if (!isConfigRecord(raw)) {
		diagnostics.push({
			code: "setup.invalid",
			message: "setup must be an object.",
			path: "setup",
		});
		return {
			config: {
				version: SETUP_CONFIG_VERSION,
				state: "pending",
				explicit: false,
			},
			diagnostics,
		};
	}
	for (const key of Object.keys(raw)) {
		if (key !== "version" && key !== "state") {
			diagnostics.push({
				code: "setup.field_unsupported",
				message: `Unsupported setup field: ${key}`,
				path: `setup.${key}`,
			});
		}
	}
	if (
		raw.version !== undefined &&
		(typeof raw.version !== "number" ||
			!Number.isInteger(raw.version) ||
			raw.version !== SETUP_CONFIG_VERSION)
	) {
		diagnostics.push({
			code: "setup.version_invalid",
			message: `setup.version must be ${SETUP_CONFIG_VERSION}.`,
			path: "setup.version",
		});
	}
	let state: SetupState = "pending";
	let explicit = false;
	if (raw.state !== undefined) {
		if (isSetupState(raw.state)) {
			state = raw.state;
			explicit = true;
		} else {
			diagnostics.push({
				code: "setup.state_invalid",
				message: `setup.state must be one of: ${SETUP_STATES.join(", ")}.`,
				path: "setup.state",
			});
		}
	}
	return {
		config: {
			version: SETUP_CONFIG_VERSION,
			state,
			explicit,
		},
		diagnostics,
	};
}

export function hasExplicitModelConfig(raw: unknown): boolean {
	if (!isConfigRecord(raw)) return false;
	const models = raw.models;
	if (!isConfigRecord(models)) return false;
	if (
		typeof models.default_provider_id === "string" &&
		models.default_provider_id.trim().length > 0
	) {
		return true;
	}
	if (
		Array.isArray(models.custom_providers) &&
		models.custom_providers.length > 0
	) {
		return true;
	}
	if (!isConfigRecord(models.providers)) return false;
	for (const value of Object.values(models.providers)) {
		if (!isConfigRecord(value)) continue;
		if (
			typeof value.auth_source === "string" ||
			typeof value.api_key === "string" ||
			typeof value.api_key_env === "string" ||
			typeof value.base_url === "string" ||
			typeof value.local_oauth_enabled === "boolean" ||
			typeof value.model_id === "string"
		) {
			return true;
		}
	}
	return false;
}
